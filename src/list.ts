// Список кодов: собрать несколько (голосом, камерой, руками), потом показать по
// очереди на весь экран, чтобы рабочий сканер считал их один за другим.

import JsBarcode from 'jsbarcode'
import QRCode from 'qrcode'
import { createElement, Keyboard, Mic, ScanBarcode, ScanText, X, type IconNode } from 'lucide'
import { storage } from './storage'

export type Source = 'voice' | 'barcode' | 'ocr' | 'manual'
export type Format = 'CODE128' | 'QR'

export interface Item {
  id: number
  code: string
  source: Source
  /** уже показан в режиме показа */
  shown?: boolean
}

export interface ListHost {
  /** что сейчас в поле и откуда оно взялось */
  field(): { code: string; source: Source }
  /** положить код из списка в поле (для правки) */
  setField(code: string, source: Source): void
  clearField(): void
  format(): Format
  status(text: string): void
}

const SOURCE_ICON: Record<Source, [IconNode, string]> = {
  voice: [Mic, 'Голосом'],
  barcode: [ScanBarcode, 'Со штрихкода'],
  ocr: [ScanText, 'По цифрам с камеры'],
  manual: [Keyboard, 'Вручную'],
}

const KEY = 'list'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

function load(): Item[] {
  try {
    const v = JSON.parse(storage.get(KEY) ?? '[]')
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

function icon(node: IconNode, label?: string) {
  const svg = createElement(node)
  if (label) svg.setAttribute('aria-label', label)
  return svg
}

/** Двойное нажатие вместо confirm(): первое просит подтвердить, второе за 3 с — делает */
function armed(btn: HTMLButtonElement, confirmText: string, action: () => void) {
  const original = btn.innerHTML
  let timer: ReturnType<typeof setTimeout> | undefined
  btn.addEventListener('click', () => {
    if (!timer) {
      btn.textContent = confirmText
      timer = setTimeout(() => {
        timer = undefined
        btn.innerHTML = original
      }, 3000)
      return
    }
    clearTimeout(timer)
    timer = undefined
    btn.innerHTML = original
    action()
  })
}

export function initList(host: ListHost) {
  let items = load()
  let editingId: number | null = null
  // повторное нажатие «В список» для кода, который уже есть
  let duplicateArmed: { code: string; timer: ReturnType<typeof setTimeout> } | null = null

  const section = $<HTMLElement>('list')
  const title = $<HTMLSpanElement>('listTitle')
  const list = $<HTMLOListElement>('listItems')
  const addLabel = $<HTMLSpanElement>('listAddLabel')

  const save = () => storage.set(KEY, JSON.stringify(items))

  function render() {
    section.hidden = items.length === 0
    title.textContent = `Список (${items.length})`
    addLabel.textContent = editingId === null ? 'В список' : 'Обновить'
    list.replaceChildren(
      ...items.map((it, i) => {
        const li = document.createElement('li')
        li.className = 'list-item'
        li.classList.toggle('editing', it.id === editingId)
        li.classList.toggle('shown', !!it.shown)

        const body = document.createElement('button')
        body.className = 'list-body'
        body.title = 'Изменить'
        const num = document.createElement('span')
        num.className = 'list-num'
        num.textContent = `${i + 1}.`
        const code = document.createElement('span')
        code.className = 'list-code'
        code.textContent = it.code
        const [srcIcon, srcLabel] = SOURCE_ICON[it.source]
        const src = icon(srcIcon, srcLabel)
        src.classList.add('list-src')
        body.append(num, code, src)
        body.onclick = () => edit(it)

        const del = document.createElement('button')
        del.className = 'list-del'
        del.setAttribute('aria-label', `Удалить ${it.code}`)
        del.append(icon(X))
        del.onclick = () => remove(it.id)

        li.append(body, del)
        return li
      }),
    )
  }

  function edit(it: Item) {
    editingId = it.id
    host.setField(it.code, it.source)
    host.status(`Правишь №${items.indexOf(it) + 1}. «Обновить» сохранит изменения`)
    render()
  }

  function remove(id: number) {
    items = items.filter((it) => it.id !== id)
    if (editingId === id) editingId = null
    save()
    render()
  }

  function add() {
    const { code, source } = host.field()
    if (!code) {
      host.status('Поле пустое: сначала продиктуй, отсканируй или введи код')
      return
    }

    let message: string
    if (editingId !== null) {
      const it = items.find((x) => x.id === editingId)
      editingId = null
      if (!it) return render()
      it.code = code
      it.source = source
      it.shown = false
      message = `№${items.indexOf(it) + 1} обновлён`
    } else {
      const dupIndex = items.findIndex((x) => x.code === code)
      if (dupIndex >= 0 && duplicateArmed?.code !== code) {
        if (duplicateArmed) clearTimeout(duplicateArmed.timer)
        duplicateArmed = { code, timer: setTimeout(() => (duplicateArmed = null), 4000) }
        host.status(`Такой код уже есть под №${dupIndex + 1}. Нажми ещё раз, чтобы добавить`)
        return
      }
      if (duplicateArmed) clearTimeout(duplicateArmed.timer)
      duplicateArmed = null
      items.push({ id: Date.now(), code, source })
      message = `Добавлен №${items.length}`
    }
    save()
    host.clearField() // очищает и строку статуса, поэтому сообщение — после
    host.status(message)
    navigator.vibrate?.(30)
    render()
  }

  const addBtn = $<HTMLButtonElement>('listAdd')
  // как у остальных кнопок у поля: не забираем фокус, чтобы клик не терялся
  addBtn.addEventListener('pointerdown', (e) => e.preventDefault())
  addBtn.addEventListener('click', add)
  armed($<HTMLButtonElement>('listClear'), 'Точно очистить?', () => {
    items = []
    editingId = null
    save()
    render()
  })
  $('listShow').addEventListener('click', () => openShow(0))

  // --- показ по очереди ---
  const show = $<HTMLDivElement>('show')
  const counter = $<HTMLSpanElement>('showCounter')
  const codeBox = $<HTMLDivElement>('showCode')
  const barcode = document.getElementById('showBarcode') as unknown as SVGSVGElement
  const qr = $<HTMLDivElement>('showQr')
  const prevBtn = $<HTMLButtonElement>('showPrev')
  const nextBtn = $<HTMLButtonElement>('showNext')
  let index = 0
  let wakeLock: WakeLockSentinel | null = null

  async function lockScreen() {
    try {
      wakeLock = (await navigator.wakeLock?.request('screen')) ?? null
    } catch {
      /* нет поддержки или отказ — экран просто погаснет по таймауту */
    }
  }
  // при сворачивании браузер отпускает блокировку, при возврате берём снова
  document.addEventListener('visibilitychange', () => {
    if (!show.hidden && document.visibilityState === 'visible') void lockScreen()
  })

  async function renderShow() {
    const it = items[index]
    if (!it) return closeShow()
    it.shown = true
    save()
    counter.textContent = `${index + 1} из ${items.length}`
    prevBtn.disabled = index === 0
    nextBtn.classList.toggle('done', index === items.length - 1)
    nextBtn.setAttribute('aria-label', index === items.length - 1 ? 'Готово' : 'Следующий')

    const isQr = host.format() === 'QR'
    barcode.style.display = isQr ? 'none' : ''
    qr.hidden = !isQr
    try {
      if (isQr) {
        qr.innerHTML = await QRCode.toString(it.code, {
          type: 'svg',
          margin: 2,
          errorCorrectionLevel: 'M',
        })
      } else {
        JsBarcode(barcode, it.code, {
          format: 'CODE128',
          width: 3,
          height: 140,
          fontSize: 28,
          margin: 16,
          background: '#ffffff',
          lineColor: '#000000',
        })
      }
    } catch (err) {
      console.error(err)
    }
  }

  function step(d: number) {
    if (index + d >= items.length) return closeShow()
    if (index + d < 0) return
    index += d
    navigator.vibrate?.(15)
    void renderShow()
  }

  function openShow(from: number) {
    if (!items.length) return
    index = from
    show.hidden = false
    history.pushState({ show: true }, '')
    void lockScreen()
    void renderShow()
  }

  function closeShow(fromHistory = false) {
    if (show.hidden) return
    show.hidden = true
    void wakeLock?.release().catch(() => {})
    wakeLock = null
    render()
    if (!fromHistory && history.state?.show) history.back()
  }

  window.addEventListener('popstate', () => closeShow(true))
  $('showClose').addEventListener('click', () => closeShow())
  prevBtn.addEventListener('click', () => step(-1))
  nextBtn.addEventListener('click', () => step(1))
  document.addEventListener('keydown', (e) => {
    if (show.hidden) return
    if (e.key === 'ArrowRight' || e.key === ' ') step(1)
    else if (e.key === 'ArrowLeft') step(-1)
    else if (e.key === 'Escape') closeShow()
  })

  // свайп влево/вправо листает, тап по коду — следующий
  let downX: number | null = null
  codeBox.addEventListener('pointerdown', (e) => (downX = e.clientX))
  codeBox.addEventListener('pointerup', (e) => {
    if (downX === null) return
    const dx = e.clientX - downX
    downX = null
    if (dx < -50) step(1)
    else if (dx > 50) step(-1)
    else if (Math.abs(dx) < 10) step(1)
  })

  render()

  return {
    /**
     * Добавить код сразу, без поля и без подтверждения повтора (серия в сканере).
     * Возвращает номер в списке и номер такого же кода, если он уже был.
     */
    addCode(code: string, source: Source): { number: number; duplicateOf: number | null } {
      const dup = items.findIndex((x) => x.code === code)
      items.push({ id: Date.now(), code, source })
      save()
      render()
      return { number: items.length, duplicateOf: dup >= 0 ? dup + 1 : null }
    },
    /** поле очистили руками — правка элемента отменяется */
    onFieldCleared() {
      if (editingId === null) return
      editingId = null
      render()
    },
  }
}
