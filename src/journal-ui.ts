import {
  clearEntries,
  deleteEntry,
  exportJournal,
  listEntries,
  updateEntry,
  type Entry,
} from './journal'
import { storage } from './storage'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

// слова с уверенностью ниже порога подсвечиваются в журнале
const LOW_CONF = 0.7

// --- настройка микрофона ---

const audioProcessingBox = $<HTMLInputElement>('audioProcessing')
audioProcessingBox.checked = storage.get('audioProcessing') === '1'
audioProcessingBox.addEventListener('change', () => {
  storage.set('audioProcessing', audioProcessingBox.checked ? '1' : '0')
  void renderJournal()
})

export function audioProcessing(): boolean {
  return audioProcessingBox.checked
}

// --- карточка проверки после диктовки ---

const review = $<HTMLElement>('review')
const reviewHeard = $<HTMLSpanElement>('reviewHeard')
const reviewDigits = $<HTMLElement>('reviewDigits')
const reviewActions = $<HTMLDivElement>('reviewActions')
const reviewFix = $<HTMLFormElement>('reviewFix')
const reviewExpected = $<HTMLInputElement>('reviewExpected')

let reviewing: { id: number; onFix(expected: string): void } | null = null

/** onFix вызывается с правильными цифрами, если пользователь их ввёл */
export function showReview(
  id: number,
  phrases: string[],
  recognized: string,
  onFix: (expected: string) => void,
) {
  reviewing = { id, onFix }
  reviewHeard.textContent = phrases.join(' | ')
  reviewDigits.textContent = recognized || '—'
  reviewActions.hidden = false
  reviewFix.hidden = true
  review.hidden = false
}

export function hideReview() {
  reviewing = null
  review.hidden = true
}

$('reviewOk').addEventListener('click', () => {
  if (reviewing) void updateEntry(reviewing.id, { verdict: 'ok', expected: undefined })
  hideReview()
})
$('reviewWrong').addEventListener('click', () => {
  reviewActions.hidden = true
  reviewFix.hidden = false
  reviewExpected.value = reviewDigits.textContent === '—' ? '' : (reviewDigits.textContent ?? '')
  reviewExpected.focus()
  reviewExpected.select()
})
reviewFix.addEventListener('submit', (e) => {
  e.preventDefault()
  const expected = reviewExpected.value.replace(/\D/g, '')
  if (reviewing) {
    void updateEntry(reviewing.id, { verdict: 'wrong', expected })
    if (expected) reviewing.onFix(expected)
  }
  reviewExpected.blur()
  hideReview()
})

// --- окно журнала ---

const dialog = $<HTMLDialogElement>('journal')
const list = $<HTMLUListElement>('journalList')
const stats = $<HTMLParagraphElement>('journalStats')
const clearBtn = $<HTMLButtonElement>('journalClear')
let audioUrls: string[] = []

$('journalBtn').addEventListener('click', () => {
  dialog.showModal()
  void renderJournal()
})
$('journalClose').addEventListener('click', () => dialog.close())
dialog.addEventListener('close', () => {
  audioUrls.forEach(URL.revokeObjectURL)
  audioUrls = []
  list.replaceChildren()
})

$('journalExport').addEventListener('click', async () => {
  const blob = await exportJournal()
  const name = `vocade-journal-${new Date().toISOString().slice(0, 10)}.json`
  const file = new File([blob], name, { type: 'application/json' })
  // на телефоне удобнее сразу отправить файл (в мессенджер, на почту)
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: name })
      return
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return
    }
  }
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000)
})

// без confirm(): первое нажатие спрашивает, второе в течение 3 с — очищает
let clearArmed: ReturnType<typeof setTimeout> | undefined
clearBtn.addEventListener('click', async () => {
  if (!clearArmed) {
    clearBtn.textContent = 'Точно очистить?'
    clearArmed = setTimeout(() => {
      clearArmed = undefined
      clearBtn.textContent = 'Очистить'
    }, 3000)
    return
  }
  clearTimeout(clearArmed)
  clearArmed = undefined
  clearBtn.textContent = 'Очистить'
  await clearEntries()
  void renderJournal()
})

function percent(part: number, total: number) {
  return total ? `${Math.round((part / total) * 100)}%` : '—'
}

function statsLine(label: string, entries: Entry[]) {
  const ok = entries.filter((e) => e.verdict === 'ok').length
  const wrong = entries.filter((e) => e.verdict === 'wrong').length
  return `${label}: ${entries.length} записей, оценено ${ok + wrong}, верно ${ok} (${percent(ok, ok + wrong)})`
}

async function renderJournal() {
  if (!dialog.open) return
  const entries = await listEntries()
  stats.textContent = [
    statsLine('Всего', entries),
    statsLine(
      'Шумоподавление выкл.',
      entries.filter((e) => !e.audioProcessing),
    ),
    statsLine(
      'Шумоподавление вкл.',
      entries.filter((e) => e.audioProcessing),
    ),
  ].join('\n')

  audioUrls.forEach(URL.revokeObjectURL)
  audioUrls = []
  list.replaceChildren(...entries.map(renderEntry))
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text !== undefined) e.textContent = text
  return e
}

function renderEntry(e: Entry): HTMLLIElement {
  const li = el('li', `entry${e.verdict ? ` is-${e.verdict}` : ''}`)

  const meta = el(
    'div',
    'entry-meta',
    `${new Date(e.at).toLocaleString('ru')} · шумоподавление ${e.audioProcessing ? 'вкл' : 'выкл'}`,
  )

  // слова с низкой уверенностью подсвечены, уверенность — в подсказке
  const heard = el('div', 'entry-main')
  heard.append('«')
  e.words.forEach((w, i) => {
    const span = el('span', w.conf < LOW_CONF ? 'low-conf' : undefined, w.word)
    span.title = `уверенность ${w.conf.toFixed(2)}`
    if (i) heard.append(' ')
    heard.append(span)
  })
  if (!e.words.length) heard.append(e.phrases.join(' '))
  heard.append('» → ', el('b', undefined, e.recognized || '—'))
  if (e.verdict === 'wrong' && e.expected) heard.append(' · надо ', el('b', undefined, e.expected))

  const actions = el('div', 'entry-actions')
  const okBtn = el('button', 'ok', '✓')
  okBtn.setAttribute('aria-label', 'Верно')
  okBtn.onclick = async () => {
    await updateEntry(e.id, { verdict: 'ok', expected: undefined })
    void renderJournal()
  }
  const wrongBtn = el('button', 'wrong', '✗')
  wrongBtn.setAttribute('aria-label', 'Неверно')
  wrongBtn.onclick = () => {
    const form = el('form', 'fix')
    const input = el('input')
    input.inputMode = 'numeric'
    input.placeholder = 'Как правильно'
    input.value = e.expected ?? e.recognized
    const save = el('button', 'ok', 'Сохранить')
    save.type = 'submit'
    form.append(input, save)
    form.onsubmit = async (ev) => {
      ev.preventDefault()
      await updateEntry(e.id, { verdict: 'wrong', expected: input.value.replace(/\D/g, '') })
      void renderJournal()
    }
    actions.replaceWith(form)
    input.focus()
  }
  const delBtn = el('button', 'ghost', '🗑')
  delBtn.setAttribute('aria-label', 'Удалить')
  delBtn.onclick = async () => {
    await deleteEntry(e.id)
    void renderJournal()
  }
  actions.append(okBtn, wrongBtn, delBtn)

  li.append(meta, heard)
  if (e.audio) {
    const url = URL.createObjectURL(e.audio)
    audioUrls.push(url)
    const audio = el('audio')
    audio.controls = true
    audio.preload = 'none'
    audio.src = url
    li.append(audio)
  }
  li.append(actions)
  return li
}
