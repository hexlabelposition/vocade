// Экран выбора чисел на снимке: снимок с рамками вокруг найденных чисел, тап
// выбирает или снимает выбор, «Все слева» / «Все справа» выбирают крайнее число
// в каждой строке. Выбранное уходит в список.
// Грузится вместе со сканером (отдельный чанк).

import { recognizeNumbers, type Shot } from './scanner'
import { groupRows, type FoundNumber } from './photo-numbers'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

const root = $<HTMLDivElement>('photo')
const status = $<HTMLSpanElement>('photoStatus')
const stage = $<HTMLDivElement>('photoStage')
const picked = $<HTMLParagraphElement>('photoPicked')
const addBtn = $<HTMLButtonElement>('photoAdd')
const zoomBtn = $<HTMLButtonElement>('photoZoom')
const quick = ['photoAll', 'photoLeft', 'photoRight'].map((id) => $<HTMLButtonElement>(id))

let session = 0 // чтобы результат старого распознавания не попал в новый снимок
let onAdd: (codes: string[]) => void = () => {}
let rows: FoundNumber[][] = []
const selected = new Set<FoundNumber>()
const boxes = new Map<FoundNumber, HTMLButtonElement>()

/** Выбранные — сверху вниз и слева направо, в таком порядке они и уйдут в список */
const ordered = () => rows.flat().filter((n) => selected.has(n))

function sync() {
  for (const [n, el] of boxes) el.classList.toggle('sel', selected.has(n))
  const codes = ordered().map((n) => n.text)
  addBtn.disabled = codes.length === 0
  addBtn.textContent = codes.length ? `В список (${codes.length})` : 'В список'
  picked.textContent = codes.join(', ')
}

function toggle(n: FoundNumber) {
  if (selected.has(n)) selected.delete(n)
  else selected.add(n)
  sync()
}

function pickSide(side: 'left' | 'right') {
  selected.clear()
  for (const r of rows) {
    // одиночные цифры (номера пунктов «1.», маркеры) пропускаем, если есть числа длиннее
    const long = r.filter((n) => n.text.replace(/\D/g, '').length > 1)
    const pool = long.length ? long : r
    selected.add(side === 'left' ? pool[0] : pool[pool.length - 1])
  }
  sync()
}

export function isPhotoOpen() {
  return !root.hidden
}

export function closePhoto() {
  session++
  root.hidden = true
  status.textContent = ''
  picked.textContent = ''
  stage.replaceChildren()
  boxes.clear()
  selected.clear()
  rows = []
}

/**
 * Показывает снимок и распознаёт на нём числа. Если есть рамка, показываем только
 * её область (крупнее, в рамки чисел проще попасть) и берём только числа в ней
 */
export async function openPhoto(shot: Shot, add: (codes: string[]) => void) {
  const { canvas, region } = shot
  const view = region ?? { x0: 0, y0: 0, x1: canvas.width, y1: canvas.height }
  const shown = document.createElement('canvas')
  shown.width = Math.round(view.x1 - view.x0)
  shown.height = Math.round(view.y1 - view.y0)
  shown
    .getContext('2d')!
    .drawImage(canvas, view.x0, view.y0, shown.width, shown.height, 0, 0, shown.width, shown.height)
  const my = ++session
  onAdd = add
  rows = []
  selected.clear()
  boxes.clear()
  root.hidden = false
  root.classList.remove('zoomed')
  zoomBtn.setAttribute('aria-pressed', 'false')
  shown.className = 'photo-img'
  stage.replaceChildren(shown)
  quick.forEach((b) => (b.disabled = true))
  status.textContent = 'Распознаю числа…'
  sync()

  let found: FoundNumber[]
  try {
    found = await recognizeNumbers(
      canvas,
      (pass, total) => {
        if (my === session) status.textContent = `Распознаю числа… ${pass}/${total}`
      },
      region,
    )
  } catch (err) {
    console.error(err)
    if (my === session) status.textContent = 'Не удалось распознать'
    return
  }
  if (my !== session) return

  rows = groupRows(found)
  status.textContent = found.length
    ? `Найдено чисел: ${found.length}. Выбери нужные`
    : 'Чисел не нашлось. Попробуй снять ближе и ровнее'
  quick.forEach((b) => (b.disabled = found.length === 0))

  // рамки в процентах от размера снимка: не зависят от масштаба показа.
  // Рамка с запасом вокруг цифр, чтобы её линия не закрывала сами цифры
  const pct = (v: number, total: number) => `${(v / total) * 100}%`
  const W = shown.width
  const H = shown.height
  for (const n of found) {
    const pad = Math.max(3, (n.y1 - n.y0) * 0.3)
    // координаты на показанной области
    const x0 = Math.max(0, n.x0 - view.x0 - pad)
    const y0 = Math.max(0, n.y0 - view.y0 - pad)
    const x1 = Math.min(W, n.x1 - view.x0 + pad)
    const y1 = Math.min(H, n.y1 - view.y0 + pad)
    const el = document.createElement('button')
    el.className = 'num-box'
    el.style.left = pct(x0, W)
    el.style.top = pct(y0, H)
    el.style.width = pct(x1 - x0, W)
    el.style.height = pct(y1 - y0, H)
    el.setAttribute('aria-label', n.text)
    el.onclick = () => toggle(n)
    boxes.set(n, el)
    stage.append(el)
  }
  sync()
}

$('photoAll').addEventListener('click', () => {
  for (const r of rows) for (const n of r) selected.add(n)
  sync()
})
$('photoLeft').addEventListener('click', () => pickSide('left'))
$('photoRight').addEventListener('click', () => pickSide('right'))
$('photoNone').addEventListener('click', () => {
  selected.clear()
  sync()
})
zoomBtn.addEventListener('click', () => {
  const on = root.classList.toggle('zoomed')
  zoomBtn.setAttribute('aria-pressed', String(on))
})
addBtn.addEventListener('click', () => {
  const codes = ordered().map((n) => n.text)
  if (codes.length) onAdd(codes)
})
