// Бенчмарк распознавания полосы цифр (только для разработки: bench.html, bun run bench).
// Прогоняет движки на одном наборе кадров и считает точность и время, чтобы
// любую замену или настройку OCR сравнивать цифрами, а не на глаз.
//
// Набор: синтетические кадры (детерминированные, по seed) и, если передан,
// экспорт журнала — кадры сканера с известными правильными цифрами.

import { readMatches } from './journal'
import { loadPaddle, paddleRead } from './paddle'
import { digitGroups } from './photo-numbers'
import { recognizeDigits, stretchContrast } from './scanner'

export interface Sample {
  /** вид искажения или 'журнал' */
  group: string
  /** правильные цифры, без пробелов */
  truth: string
  canvas: HTMLCanvasElement
}

export interface Engine {
  name: string
  /** готовит модель; время подготовки в замеры не входит */
  init(): Promise<void>
  /** числа на кадре через пробел, '' — ничего. Кадр не менять */
  read(frame: HTMLCanvasElement): Promise<string>
}

/** то, что сейчас работает в сканере: растяжка контраста + Tesseract */
const tesseract: Engine = {
  name: 'tesseract',
  async init() {
    await recognizeDigits(blank())
  },
  async read(frame) {
    const r = await recognizeDigits(copy(frame))
    return r ? r.groups.join(' ') : ''
  },
}

/** PP-OCRv5: числа из прочитанной строки; contrast — с той же растяжкой, что у Tesseract */
const paddle = (contrast: boolean): Engine => ({
  name: contrast ? 'paddle+контраст' : 'paddle',
  async init() {
    await loadPaddle()
    await paddleRead(blank())
  },
  async read(frame) {
    const c = copy(frame)
    if (contrast) stretchContrast(c)
    return digitGroups(await paddleRead(c)).join(' ')
  },
})

export const ENGINES: Engine[] = [tesseract, paddle(false), paddle(true)]

function blank() {
  const c = document.createElement('canvas')
  c.width = 200
  c.height = 64
  const ctx = c.getContext('2d')!
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, c.width, c.height)
  return c
}

function copy(src: HTMLCanvasElement) {
  const c = document.createElement('canvas')
  c.width = src.width
  c.height = src.height
  c.getContext('2d')!.drawImage(src, 0, 0)
  return c
}

// --- синтетический набор ---

/** mulberry32: одинаковые кадры при каждом запуске */
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = seed
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// Размер как у полосы в сканере на телефоне: ~5:1, высота от 64 px
const W = 400
const H = 80
const FONTS = ['sans-serif', 'monospace', 'serif', 'Arial Narrow, sans-serif']

type Distort =
  'чисто' | 'размыто' | 'шум' | 'экран' | 'наклон' | 'мелко' | 'группы' | 'смаз' | 'бумага'
// новые виды — только в конец: иначе поменяются кадры уже существующих
const DISTORTS: Distort[] = [
  'чисто',
  'размыто',
  'шум',
  'экран',
  'наклон',
  'мелко',
  'группы',
  'смаз',
  'бумага',
]

function digitsOf(r: () => number, n: number): string {
  let s = ''
  for (let i = 0; i < n; i++) s += Math.floor(r() * 10)
  // строку из одной цифры сканер отбрасывает (полосы штрихкода): не генерируем
  return /^(\d)\1+$/.test(s) ? digitsOf(r, n) : s
}

function synthSample(r: () => number, d: Distort): Sample {
  const c = document.createElement('canvas')
  c.width = W
  c.height = H
  const ctx = c.getContext('2d')!
  const truth = digitsOf(r, 6 + Math.floor(r() * 9)) // 6–14 цифр
  // группы: «70 4607…» или «1234-5678» — правильный ответ всё равно все цифры
  let text = truth
  if (d === 'группы') {
    const cut = 2 + Math.floor(r() * (truth.length - 4))
    text = truth.slice(0, cut) + (r() < 0.5 ? ' ' : '-') + truth.slice(cut)
  }
  // экран: серые цифры на сером фоне; остальное — тёмное на светлом
  const bg = d === 'экран' ? 120 + r() * 40 : 215 + r() * 40
  const fg = d === 'экран' ? bg - 45 - r() * 25 : 10 + r() * 50
  ctx.fillStyle = `rgb(${bg},${bg},${bg - 5})`
  ctx.fillRect(0, 0, W, H)
  const size = d === 'мелко' ? 20 + r() * 6 : 34 + r() * 16
  ctx.font = `${size}px ${FONTS[Math.floor(r() * FONTS.length)]}`
  // по ширине влезает: шрифт ужимаем под полосу
  const fit = Math.min(1, (W * 0.9) / ctx.measureText(text).width)
  ctx.save()
  ctx.translate(W / 2 + (r() - 0.5) * 20, H / 2 + (r() - 0.5) * 8)
  if (d === 'наклон') ctx.rotate((r() - 0.5) * 0.1) // ±3°
  // наклейка снята не прямо: перспективу приближаем сдвигом и сжатием
  if (d === 'бумага') ctx.transform(1, (r() - 0.5) * 0.08, (r() - 0.5) * 0.5, 0.8 + r() * 0.2, 0, 0)
  ctx.scale(fit, 1)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = `rgb(${fg},${fg},${fg})`
  if (d === 'размыто') ctx.filter = `blur(${0.8 + r() * 1.2}px)`
  if (d === 'бумага') ctx.filter = `blur(${0.3 + r() * 0.7}px)`
  if (d === 'смаз') {
    // рука дрогнула: текст размазан по горизонтали на 3–14 px
    const len = 3 + r() * 11
    const steps = Math.ceil(len)
    ctx.globalAlpha = 1 / steps
    for (let i = 0; i < steps; i++) ctx.fillText(text, (i / steps - 0.5) * len, 0)
    ctx.globalAlpha = 1
  } else ctx.fillText(text, 0, 0)
  ctx.restore()
  if (d === 'шум' || d === 'экран') {
    const img = ctx.getImageData(0, 0, W, H)
    const p = img.data
    const amp = d === 'шум' ? 50 : 18
    // экран: муар — косые полосы, как при съёмке монитора
    const period = 3 + r() * 3
    const angle = r() * Math.PI
    const [ca, sa] = [Math.cos(angle), Math.sin(angle)]
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4
        const moire = d === 'экран' ? 14 * Math.sin(((x * ca + y * sa) / period) * 2 * Math.PI) : 0
        const v = moire + (r() - 0.5) * amp
        p[i] += v
        p[i + 1] += v
        p[i + 2] += v
      }
    ctx.putImageData(img, 0, 0)
  }
  if (d === 'бумага') paperLight(ctx, r)
  return { group: d, truth, canvas: c }
}

/**
 * Свет на наклейке, снятой вживую: неровное освещение (с одного края темнее),
 * тень от руки или телефона, блик от лампы и фактура бумаги
 */
function paperLight(ctx: CanvasRenderingContext2D, r: () => number) {
  ctx.save()
  // освещение: затемнение к случайному краю
  ctx.globalCompositeOperation = 'multiply'
  const dark = 140 + r() * 80
  const g = ctx.createLinearGradient(r() < 0.5 ? 0 : W, r() * H, r() < 0.5 ? W : 0, r() * H)
  g.addColorStop(0, `rgb(${dark},${dark},${dark - 10})`)
  g.addColorStop(1, '#fff')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, W, H)
  // тень: мягкая тёмная полоса через часть полосы
  if (r() < 0.6) {
    const x = r() * W
    const w = 60 + r() * 140
    const sh = ctx.createLinearGradient(x - w, 0, x + w, 0)
    const k = 120 + r() * 60
    sh.addColorStop(0, '#fff')
    sh.addColorStop(0.5, `rgb(${k},${k},${k})`)
    sh.addColorStop(1, '#fff')
    ctx.fillStyle = sh
    ctx.fillRect(0, 0, W, H)
  }
  // блик: светлое пятно, частично гасит цифры (глянцевая наклейка)
  if (r() < 0.6) {
    ctx.globalCompositeOperation = 'screen'
    const x = r() * W
    const y = r() * H
    const rad = 20 + r() * 50
    const gl = ctx.createRadialGradient(x, y, 0, x, y, rad)
    gl.addColorStop(0, `rgba(255,255,255,${0.5 + r() * 0.35})`)
    gl.addColorStop(1, 'rgba(255,255,255,0)')
    ctx.fillStyle = gl
    ctx.fillRect(0, 0, W, H)
  }
  ctx.restore()
  // фактура бумаги и шум матрицы
  const img = ctx.getImageData(0, 0, W, H)
  const p = img.data
  for (let i = 0; i < p.length; i += 4) {
    const v = (r() - 0.5) * 16
    p[i] += v
    p[i + 1] += v
    p[i + 2] += v
  }
  ctx.putImageData(img, 0, 0)
}

export function synthSet(perGroup = 20, seed = 1): Sample[] {
  const r = rng(seed)
  const out: Sample[] = []
  for (const d of DISTORTS) for (let i = 0; i < perGroup; i++) out.push(synthSample(r, d))
  return out
}

// --- экспорт журнала ---

interface ExportedScan {
  kind: 'barcode' | 'ocr'
  truth: string | null
  image: string
}

/** кадры сканера из экспорта журнала, у которых известны правильные цифры */
export async function journalSet(json: { scans?: ExportedScan[] }): Promise<Sample[]> {
  const scans = (json.scans ?? []).filter((s) => s.truth)
  return Promise.all(
    scans.map(async (s) => {
      const bmp = await createImageBitmap(await (await fetch(s.image)).blob())
      const c = document.createElement('canvas')
      c.width = bmp.width
      c.height = bmp.height
      c.getContext('2d')!.drawImage(bmp, 0, 0)
      bmp.close()
      return {
        group: `журнал: ${s.kind === 'barcode' ? 'штрихкод' : 'цифры'}`,
        truth: s.truth!,
        canvas: c,
      }
    }),
  )
}

// --- прогон ---

export interface GroupResult {
  group: string
  n: number
  /** правильные цифры есть в прочитанном */
  found: number
  /** прочитано ровно это, без лишних цифр */
  exact: number
}

export interface EngineResult {
  engine: string
  n: number
  found: number
  exact: number
  msAvg: number
  msP95: number
  groups: GroupResult[]
  /** первые ошибки, для разбора */
  misses: { group: string; truth: string; read: string }[]
}

export async function runBench(
  samples: Sample[],
  engines = ENGINES,
  onProgress?: (msg: string) => void,
): Promise<EngineResult[]> {
  const results: EngineResult[] = []
  for (const e of engines) {
    onProgress?.(`${e.name}: загрузка`)
    await e.init()
    const times: number[] = []
    const groups = new Map<string, GroupResult>()
    const misses: EngineResult['misses'] = []
    for (const [i, s] of samples.entries()) {
      const t = performance.now()
      const read = await e.read(s.canvas)
      times.push(performance.now() - t)
      const g = groups.get(s.group) ?? { group: s.group, n: 0, found: 0, exact: 0 }
      groups.set(s.group, g)
      g.n++
      const found = readMatches(read, s.truth)
      if (found) g.found++
      if (read.replace(/\D/g, '') === s.truth) g.exact++
      else if (misses.length < 30) misses.push({ group: s.group, truth: s.truth, read })
      if (i % 10 === 0) onProgress?.(`${e.name}: ${i + 1}/${samples.length}`)
    }
    times.sort((a, b) => a - b)
    const gs = [...groups.values()]
    results.push({
      engine: e.name,
      n: samples.length,
      found: gs.reduce((a, g) => a + g.found, 0),
      exact: gs.reduce((a, g) => a + g.exact, 0),
      msAvg: Math.round(times.reduce((a, b) => a + b, 0) / times.length),
      msP95: Math.round(times[Math.floor(times.length * 0.95)] ?? 0),
      groups: gs,
      misses,
    })
  }
  return results
}

/** Таблица результатов текстом: для страницы и для консоли */
export function formatResults(results: EngineResult[]): string {
  const pct = (a: number, n: number) => (n ? `${Math.round((a / n) * 100)}%` : '—').padStart(5)
  const lines: string[] = []
  for (const r of results) {
    lines.push(
      `${r.engine}: найдено ${pct(r.found, r.n)}, точно ${pct(r.exact, r.n)} из ${r.n}; ` +
        `${r.msAvg} мс/кадр (p95 ${r.msP95})`,
    )
    for (const g of r.groups)
      lines.push(`  ${g.group.padEnd(20)} ${pct(g.found, g.n)} ${pct(g.exact, g.n)}  (${g.n})`)
  }
  return lines.join('\n')
}
