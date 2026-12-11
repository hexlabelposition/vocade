// Распознавание строки моделью PP-OCRv5 (английская mobile, ONNX) через
// onnxruntime-web в wasm. Модель и словарь скачивает scripts/fetch-ocr-model.sh
// в public/ocr. Только распознавание строки, без поиска текста на картинке:
// полоса цифр в сканере — это и есть одна строка.

import * as ort from 'onnxruntime-web/wasm'
import ortWasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url'

// высота входа модели PP-OCRv5 rec; ширина любая, пропорционально кадру
const H = 48
// длиннее не бывает: полоса в сканере ~5:1, это с большим запасом
const MAX_W = 960

interface Model {
  session: ort.InferenceSession
  /** индекс класса → символ; 0 — пусто (CTC blank) */
  chars: string[]
}

let model: Promise<Model> | null = null

export function loadPaddle(): Promise<Model> {
  model ??= (async () => {
    ort.env.wasm.wasmPaths = { wasm: ortWasmUrl }
    // потоки wasm нужны SharedArrayBuffer, а он есть только при cross-origin
    // isolation (GitHub Pages её не даёт) — тогда один поток
    ort.env.wasm.numThreads = crossOriginIsolated
      ? Math.min(4, navigator.hardwareConcurrency || 1)
      : 1
    const base = `${import.meta.env.BASE_URL}ocr/`
    const [session, dict] = await Promise.all([
      ort.InferenceSession.create(`${base}paddle-rec.onnx`, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      }),
      fetch(`${base}paddle-dict.txt`).then((r) => {
        if (!r.ok) throw new Error(`словарь PP-OCR: ${r.status}`)
        return r.text()
      }),
    ])
    const lines = dict.replace(/\r/g, '').split('\n')
    if (lines.at(-1) === '') lines.pop()
    // как в PaddleOCR: blank в начале, пробел в конце (use_space_char)
    return { session, chars: ['', ...lines, ' '] }
  })()
  model.catch(() => (model = null))
  return model
}

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

/**
 * Прямоугольник текста на полосе. Модель распознавания обучена на строках,
 * обрезанных вплотную (в PaddleOCR их вырезает детектор): на полосе с пустыми
 * полями она путается — короткое число на широкой полосе читала как
 * «cYanmaGentaYellow» (надпись с цветовых шкал из обучающих картинок).
 * Текст — пиксели, заметно отличающиеся от фона; фон — то, чего больше
 * (тёмные цифры на светлом и светлые на тёмном экране — одинаково).
 */
export function textRect(src: HTMLCanvasElement): Rect {
  const { width: w, height: h } = src
  const full = { x: 0, y: 0, w, h }
  const px = src.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, w, h).data
  const gray = new Uint8Array(w * h)
  const hist = new Uint32Array(256)
  for (let i = 0; i < w * h; i++) {
    gray[i] = (px[i * 4] * 77 + px[i * 4 + 1] * 150 + px[i * 4 + 2] * 29) >> 8
    hist[gray[i]]++
  }
  const level = (share: number) => {
    let acc = 0
    for (let v = 0; v < 256; v++) if ((acc += hist[v]) >= w * h * share) return v
    return 255
  }
  const lo = level(0.02)
  const hi = level(0.98)
  const med = level(0.5)
  if (hi - lo < 24) return full // пусто или сплошной шум: обрезать не по чему
  // фон — медиана (его больше всего); медиана ближе к светлому краю — текст тёмный
  const dark = hi - med < med - lo
  const mid = (lo + hi) / 2
  const ink = (v: number) => (dark ? v < mid : v > mid)
  const cols = new Uint32Array(w)
  const rows = new Uint32Array(h)
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (ink(gray[y * w + x])) {
        cols[x]++
        rows[y]++
      }
  // столбец/строка с текстом — где таких пикселей не единицы (шум, пылинки)
  const span = (p: Uint32Array, min: number) => {
    let a = 0
    while (a < p.length && p[a] < min) a++
    let b = p.length - 1
    while (b > a && p[b] < min) b--
    return [a, b] as const
  }
  const [y0, y1] = span(rows, Math.max(2, w * 0.01))
  const [x0, x1] = span(cols, Math.max(1, h * 0.04))
  if (x1 <= x0 || y1 <= y0) return full
  const th = y1 - y0 + 1
  // запас: по краям — полсимвола, сверху и снизу — немного, как у строк детектора
  const px0 = Math.max(0, x0 - th * 0.5)
  const py0 = Math.max(0, y0 - th * 0.15)
  return {
    x: px0,
    y: py0,
    w: Math.min(w, x1 + 1 + th * 0.5) - px0,
    h: Math.min(h, y1 + 1 + th * 0.15) - py0,
  }
}

/** Текст строки на картинке (как прочитала модель, все символы) */
export async function paddleRead(src: HTMLCanvasElement): Promise<string> {
  const { session, chars } = await loadPaddle()
  const r = textRect(src)
  const w = Math.max(16, Math.min(MAX_W, Math.round((H * r.w) / r.h)))
  const c = document.createElement('canvas')
  c.width = w
  c.height = H
  const ctx = c.getContext('2d', { willReadFrequently: true })!
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(src, r.x, r.y, r.w, r.h, 0, 0, w, H)
  const px = ctx.getImageData(0, 0, w, H).data
  // CHW, порядок каналов BGR (PaddleOCR читает картинки через OpenCV), [-1, 1]
  const n = w * H
  const input = new Float32Array(3 * n)
  for (let i = 0; i < n; i++) {
    input[i] = px[i * 4 + 2] / 127.5 - 1
    input[n + i] = px[i * 4 + 1] / 127.5 - 1
    input[2 * n + i] = px[i * 4] / 127.5 - 1
  }
  const feeds = { [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, H, w]) }
  const out = (await session.run(feeds))[session.outputNames[0]]
  const [, steps, classes] = out.dims as number[]
  const probs = out.data as Float32Array
  // CTC: на каждом шаге самый вероятный класс, повторы схлопываем, blank выкидываем
  let text = ''
  let prev = 0
  for (let t = 0; t < steps; t++) {
    let best = 0
    let bestP = -Infinity
    for (let k = 0; k < classes; k++) {
      const p = probs[t * classes + k]
      if (p > bestP) {
        bestP = p
        best = k
      }
    }
    if (best !== prev && best !== 0) text += chars[best] ?? ''
    prev = best
  }
  return text
}
