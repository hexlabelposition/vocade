// Сканер с камеры: одновременно пытаемся прочитать штрихкод Code128 (ZXing) и
// распознать строку цифр под ним (Tesseract). Всё работает в браузере офлайн:
// wasm и языковые данные раздаёт сам сайт и кэширует service worker.
// Модуль грузится отдельным чанком только при открытии сканера.

import { prepareZXingModule, readBarcodes, type ReaderOptions } from 'zxing-wasm/reader'
import zxingWasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url'
import { createWorker, PSM, type Worker } from 'tesseract.js'
import tesseractWorkerUrl from 'tesseract.js/dist/worker.min.js?url'
import tesseractCoreUrl from 'tesseract.js-core/tesseract-core-simd-lstm.wasm.js?url'
import { timeOperation } from './journal'
import {
  dashParts,
  digitGroups,
  extractNumbers,
  mergeReads,
  dropLoneDigits,
  rememberDash,
  type Box,
  type FoundNumber,
  type OcrWord,
} from './photo-numbers'

prepareZXingModule({
  overrides: {
    locateFile: (path: string, prefix: string) =>
      path.endsWith('.wasm') ? zxingWasmUrl : prefix + path,
  },
})

const READER: ReaderOptions = {
  formats: ['Code128'],
  tryHarder: true,
  tryRotate: true, // этикетку не всегда держат ровно
  tryInvert: false,
  tryDownscale: true,
  maxNumberOfSymbols: 1,
}

// цифры одним числом принимаем, когда одна и та же строка распознана столько раз
const OCR_AGREE = 3
// Строку из нескольких чисел (через пробел или тире) сами берём только после
// стольких совпадений и не раньше OCR_MULTI_MIN_MS: есть время тапнуть нужное, а
// на соседних кадрах успевает прочитаться вся строка. Раньше строка из чисел
// одной длины («5 63 84 75 71 13») считалась одним кодом из пар и бралась после
// трёх совпадений — в том числе без потерянного края («5638475» без «13»).
// Совсем не брать нельзя: коды из пар цифр («12 34 56 78») бывают
const OCR_AGREE_MULTI = 6
// на быстром устройстве совпадения набираются за секунду — ждём не меньше этого
const OCR_MULTI_MIN_MS = 3000
// столько последних распознаваний помним для голосования (не меньше OCR_AGREE_MULTI)
const OCR_WINDOW = 12
// кнопки выбора цифр меняются не чаще, а после касания — не раньше чем через столько
const PICK_HOLD_MS = 1200
// в серии после добавления кода даём время навести камеру на следующий
const BATCH_COOLDOWN_MS = 1200
const OCR_MIN_LEN = 4
const OCR_MAX_LEN = 24

export type ScanSource = 'barcode' | 'ocr'

export interface ScanResult {
  text: string
  source: ScanSource
  /** полоса цифр в этот момент, до растяжки контраста — для журнала */
  frame?: HTMLCanvasElement
  /** что Tesseract прочитал на этом кадре (числа через пробел); у штрихкода не задано */
  read?: string
  /** сколько мс ушло на считывание: от включения камеры, в серии — от прошлого кода */
  ms?: number
  /** кто прочитал штрихкод */
  decoder?: BarcodeDecoder
  /** чем прочитаны цифры (read) */
  engine?: OcrEngine
}

export interface ScannerUi {
  root: HTMLElement
  video: HTMLVideoElement
  /** рамка под штрихкод: ZXing ищет код в ней */
  frame: HTMLElement
  /** полоса под цифры внутри рамки: её распознаёт Tesseract */
  digitsZone: HTMLElement
  status: HTMLElement
  /**
   * Кнопки для цифр: «Взять» без ожидания согласия кадров, а если в строке
   * несколько чисел — выбор: целиком или одно из них
   */
  pick: HTMLElement
  torch: HTMLButtonElement
  zoom: HTMLButtonElement
}

let ocrWorker: Promise<Worker> | null = null
// Второй поток. В сканере распознаёт полосу вместе с первым (кадры вдвое чаще),
// на снимке — второй проход параллельно с первым
let photoWorker: Promise<Worker> | null = null

// живое распознавание полосы: одна строка, цифры
const LIVE_PARAMS = {
  // пробел и тире — чтобы видеть границы между числами («70 4607123456»)
  tessedit_char_whitelist: '0123456789 -',
  tessedit_pageseg_mode: PSM.SINGLE_LINE,
}
// снимок целиком: текст где угодно, все символы. Если оставить «только цифры»,
// Tesseract превращает буквы обычного текста в мусорные числа
const PHOTO_PARAMS = {
  tessedit_char_whitelist: '',
  tessedit_pageseg_mode: PSM.SPARSE_TEXT,
}
// Длинная сторона снимка для распознавания. Подобрано на фото экрана монитора:
// при 2048 все числа читаются и при уменьшении большого фото, и при увеличении
// маленького; при 3072 Tesseract начинает путать цифры, да и медленнее
const PHOTO_SIDE = 2048

/**
 * Все числа на снимке с их рамками (в пикселях снимка). Два прохода: по самому
 * снимку и по серой размытой копии. Размытие спасает фото монитора (муар), но
 * портит чёткие картинки: на скриншоте с крупными цифрами без него 6 из 6, с ним
 * 0 из 6. Результаты объединяем (mergeReads).
 */
export async function recognizeNumbers(
  img: HTMLCanvasElement,
  region: Box | null = null,
): Promise<FoundNumber[]> {
  const [w, w2] = await Promise.all([getOcr(), getPhotoOcr()])
  await Promise.all([w.setParameters(PHOTO_PARAMS), w2.setParameters(PHOTO_PARAMS)])
  const read = async (worker: Worker, src: HTMLCanvasElement) => {
    const { data } = await worker.recognize(src, {}, { blocks: true, text: false })
    const words: OcrWord[] = []
    for (const b of data.blocks ?? [])
      for (const p of b.paragraphs) for (const l of p.lines) words.push(...l.words)
    // в рамке берём и одиночные цифры: мусор из одиночных цифр (часы, значки,
    // номера вкладок) почти весь снаружи. Без рамки — от двух цифр
    return extractNumbers(words, region ? 1 : 2)
  }
  try {
    // проходы параллельно в двух потоках: результат тот же, а на тесте
    // 1,16 с вместо 1,67 с на снимок
    const [plain, blurred] = await Promise.all([read(w2, img), read(w, prepareForOcr(img))])
    const all = mergeReads(plain, blurred)
    // Распознаём весь снимок, а оставляем только числа в рамке. Обрезать снимок до
    // распознавания хуже: на фото монитора 3 из 6 вместо 6 из 6 — похоже,
    // окружение помогает Tesseract'у выбрать порог яркости
    if (!region) return all
    return dropLoneDigits(
      all.filter((n) => {
        const cx = (n.x0 + n.x1) / 2
        const cy = (n.y0 + n.y1) / 2
        return cx >= region.x0 && cx <= region.x1 && cy >= region.y0 && cy <= region.y1
      }),
    )
  } finally {
    await Promise.all([w.setParameters(LIVE_PARAMS), w2.setParameters(LIVE_PARAMS)])
  }
}

/**
 * Копия снимка для Tesseract: серая и чуть размытая (3×3). Размытие гасит муар —
 * полосы, которые даёт съёмка монитора и которые ломают Tesseract'у буквы.
 * Делаем вручную, а не ctx.filter: в Safari фильтр холста есть не везде.
 */
function prepareForOcr(src: HTMLCanvasElement): HTMLCanvasElement {
  const { width: w, height: h } = src
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  const ctx = c.getContext('2d')!
  ctx.drawImage(src, 0, 0)
  const img = ctx.getImageData(0, 0, w, h)
  const d = img.data
  const gray = new Float32Array(w * h)
  for (let i = 0; i < w * h; i++)
    gray[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]
  // размытие 3×3 в два прохода: по горизонтали, потом по вертикали
  const tmp = new Float32Array(w * h)
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x
      tmp[i] = (gray[x > 0 ? i - 1 : i] + gray[i] + gray[x < w - 1 ? i + 1 : i]) / 3
    }
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x
      const v = (tmp[y > 0 ? i - w : i] + tmp[i] + tmp[y < h - 1 ? i + w : i]) / 3
      d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = v
    }
  ctx.putImageData(img, 0, 0)
  return c
}

/**
 * Картинка (кадр, фото, файл) на canvas с длинной стороной PHOTO_SIDE: большое
 * фото уменьшаем, маленькое (скриншот, фото из мессенджера) увеличиваем
 */
export function toPhotoCanvas(src: CanvasImageSource, width: number, height: number) {
  const k = PHOTO_SIDE / Math.max(width, height)
  const c = document.createElement('canvas')
  c.width = Math.round(width * k)
  c.height = Math.round(height * k)
  const ctx = c.getContext('2d')!
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(src, 0, 0, c.width, c.height)
  return c
}

/** Снимок и область рамки на нём (null — рамки нет, например фото из галереи) */
export interface Shot {
  canvas: HTMLCanvasElement
  region: Box | null
}

// запас вокруг рамки: перенос рамки с видео на фото не всегда точный
const REGION_MARGIN = 0.06

/**
 * Переносит прямоугольник из координат видео на снимок. Видео (обычно 16:9) —
 * центральная часть кадра камеры, фото (обычно 4:3) — весь кадр, поэтому видео
 * вписываем в фото по центру.
 */
function mapRegion(
  r: { x: number; y: number; w: number; h: number },
  vw: number,
  vh: number,
  pw: number,
  ph: number,
): Box {
  const s = Math.min(pw / vw, ph / vh)
  const ox = (pw - vw * s) / 2
  const oy = (ph - vh * s) / 2
  const mx = r.w * s * REGION_MARGIN
  const my = r.h * s * REGION_MARGIN
  return {
    x0: Math.max(0, ox + r.x * s - mx),
    y0: Math.max(0, oy + r.y * s - my),
    x1: Math.min(pw, ox + (r.x + r.w) * s + mx),
    y1: Math.min(ph, oy + (r.y + r.h) * s + my),
  }
}

/** Фото из галереи */
export async function fileToPhotoCanvas(file: Blob) {
  const bmp = await createImageBitmap(file) // поворот по EXIF браузер учитывает сам
  try {
    return toPhotoCanvas(bmp, bmp.width, bmp.height)
  } finally {
    bmp.close()
  }
}

async function newWorker(params: Partial<Record<string, string>>): Promise<Worker> {
  const w = await createWorker('eng', 1 /* только LSTM */, {
    workerPath: tesseractWorkerUrl,
    corePath: tesseractCoreUrl,
    langPath: `${import.meta.env.BASE_URL}ocr`,
    cacheMethod: 'none', // офлайн обеспечивает service worker
    gzip: true,
  })
  await w.setParameters(params)
  return w
}

/** Поток живого распознавания полосы (его же снимок берёт на время второго прохода) */
function getOcr(): Promise<Worker> {
  ocrWorker ??= timeOperation('tesseract-primary-load', () => newWorker(LIVE_PARAMS))
  ocrWorker.catch(() => (ocrWorker = null))
  return ocrWorker
}

/** Второй поток: полоса в сканере и второй проход снимка. Создаём при открытии сканера */
function getPhotoOcr(): Promise<Worker> {
  photoWorker ??= timeOperation('tesseract-secondary-load', () => newWorker(LIVE_PARAMS))
  photoWorker.catch(() => (photoWorker = null))
  return photoWorker
}

/** Текст штрихкода Code128 на картинке или null. Code128 содержит контрольную сумму */
export async function decodeBarcode(img: ImageData): Promise<string | null> {
  const [hit] = await readBarcodes(img, READER)
  return hit?.isValid && hit.text ? hit.text : null
}

export type BarcodeDecoder = 'native' | 'zxing'

interface NativeDetector {
  detect(src: ImageData): Promise<{ rawValue: string }[]>
}
let nativeDetector: Promise<NativeDetector | null> | null = null

/**
 * Встроенный в браузер BarcodeDetector (Chrome на Android — ML Kit): работает
 * вне главного потока и быстрее ZXing в wasm. null — его нет или он не умеет
 * Code128 (десктопный Chrome на Linux/Windows, Firefox, Safari).
 */
function getNativeDetector(): Promise<NativeDetector | null> {
  nativeDetector ??= (async () => {
    type Ctor = (new (o: { formats: string[] }) => NativeDetector) & {
      getSupportedFormats(): Promise<string[]>
    }
    const BD = (window as unknown as { BarcodeDetector?: Ctor }).BarcodeDetector
    if (!BD) return null
    try {
      if (!(await BD.getSupportedFormats()).includes('code_128')) return null
      return new BD({ formats: ['code_128'] })
    } catch {
      return null
    }
  })()
  return nativeDetector
}

// со встроенным детектором ZXing всё равно пробуем на каждом таком кадре: он
// с tryHarder вытягивает повреждённые коды, которые ML Kit может не взять
const ZXING_EVERY = 4

/**
 * Цифры в строке на картинке или null. Уверенность Tesseract не используем: на
 * слегка размытом кадре он читает цифры верно, но оценивает себя в 0–2 из 100.
 * Надёжность даёт голосование по нескольким кадрам (см. OCR_AGREE).
 */
/** чем распознаётся полоса цифр */
export type OcrEngine = 'paddle' | 'tesseract'

/** Текст полосы и слова с рамками символов (по ним делится строка через тире) */
export type StripReader = (img: HTMLCanvasElement) => Promise<{ text: string; words: OcrWord[] }>

export const tesseractStrip =
  (worker?: Worker): StripReader =>
  async (img) => {
    const w = worker ?? (await getOcr())
    const { data } = await w.recognize(img, {}, { text: true, blocks: true })
    const words: OcrWord[] = []
    for (const b of data.blocks ?? [])
      for (const p of b.paragraphs) for (const l of p.lines) words.push(...l.words)
    return { text: data.text, words }
  }

/**
 * PP-OCRv5: на полосе цифр с камеры точнее Tesseract — на снятом экране и на
 * наклейке вживую (неровный свет, блик) в бенчмарке 95–100% против 45–50%.
 * Рамки символов — по шагам модели, для деления строки через тире этого хватает.
 */
export const paddleStrip: StripReader = async (img) => {
  const { paddleRead } = await import('./paddle')
  const { text, chars } = await paddleRead(img)
  if (!chars.length) return { text, words: [] }
  const box = (x0: number, x1: number) => ({ x0, x1, y0: 0, y1: img.height })
  const word: OcrWord = {
    text,
    bbox: box(chars[0].x, chars[chars.length - 1].x),
    symbols: chars.map((ch) => ({ text: ch.c, bbox: box(ch.x, ch.x) })),
  }
  return { text, words: [word] }
}

const stripReader = (engine: OcrEngine) => (engine === 'paddle' ? paddleStrip : tesseractStrip())

let paddleReady: Promise<boolean> | null = null

/** Загружается ли PP-OCR (модель и onnxruntime); нет — полосу читает Tesseract */
function livePaddle(): Promise<boolean> {
  paddleReady ??= timeOperation('pp-ocr-load', async () => {
    const { loadPaddle } = await import('./paddle')
    return loadPaddle()
  }).then(
    () => true,
    (err) => {
      console.warn('PP-OCR не загрузился, цифры читает Tesseract', err)
      paddleReady = null // в следующий раз попробуем снова
      return false
    },
  )
  return paddleReady
}

export async function recognizeDigits(
  img: HTMLCanvasElement,
  read: StripReader = tesseractStrip(),
): Promise<{ digits: string; groups: string[]; center: string | null } | null> {
  stretchContrast(img)
  const { text, words } = await read(img)
  // через тире — разные числа: предлагаем их по частям, главное — то, что в центре
  const dash = dashParts(words, img.width)
  const groups = dash?.parts ?? digitGroups(text)
  const digits = groups.join('')
  if (digits.length < OCR_MIN_LEN || digits.length > OCR_MAX_LEN) return null
  // полосы штрихкода, попавшие в полосу цифр, читаются как «1111…»
  if (/^(\d)\1+$/.test(digits)) return null
  const center = dash && dash.center.length >= 2 ? dash.center : null
  return { digits, groups, center }
}

/**
 * Что Tesseract читает на кадре полосы (числа через пробел, '' — ничего). Кадр
 * не меняется. Для журнала: прочитал ли он цифры под найденным штрихкодом
 */
export async function readDigitsText(
  frame: HTMLCanvasElement,
): Promise<{ read: string; engine: OcrEngine }> {
  const engine: OcrEngine = (await livePaddle()) ? 'paddle' : 'tesseract'
  const read = await recognizeDigits(copyCanvas(frame), stripReader(engine))
  return { read: read ? read.groups.join(' ') : '', engine }
}

function copyCanvas(src: HTMLCanvasElement): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = src.width
  c.height = src.height
  c.getContext('2d')!.drawImage(src, 0, 0)
  return c
}

/**
 * Серое с растянутым контрастом: самые тёмные 2% — в чёрное, самые светлые 2% —
 * в белое. Снятый камерой экран — это серые цифры на сером фоне, и Tesseract
 * теряет и склеивает числа. На фото монитора с телефона строку «5 63 84 75 71 13»
 * целиком верно читали в 4 кадрах из 40, с растяжкой — в 15; чистые строки
 * читаются как прежде. Порог (Оцу, адаптивный) и размытие хуже растяжки.
 */
export function stretchContrast(c: HTMLCanvasElement) {
  const ctx = c.getContext('2d', { willReadFrequently: true })!
  const img = ctx.getImageData(0, 0, c.width, c.height)
  const p = img.data
  const n = c.width * c.height
  const gray = new Uint8Array(n)
  const hist = new Uint32Array(256)
  for (let i = 0; i < n; i++) {
    const v = (p[i * 4] * 77 + p[i * 4 + 1] * 150 + p[i * 4 + 2] * 29) >> 8
    gray[i] = v
    hist[v]++
  }
  const level = (share: number) => {
    let acc = 0
    for (let v = 0; v < 256; v++) if ((acc += hist[v]) >= n * share) return v
    return 255
  }
  const lo = level(0.02)
  const hi = Math.max(level(0.98), lo + 1)
  const k = 255 / (hi - lo)
  for (let i = 0; i < n; i++) {
    const v = Math.max(0, Math.min(255, (gray[i] - lo) * k))
    p[i * 4] = p[i * 4 + 1] = p[i * 4 + 2] = v
  }
  ctx.putImageData(img, 0, 0)
}

/** Ждёт следующий кадр видео (где нет requestVideoFrameCallback — ~1/30 с) */
function nextFrame(video: HTMLVideoElement): Promise<void> {
  return new Promise((r) => {
    if ('requestVideoFrameCallback' in video && video.readyState >= 2)
      video.requestVideoFrameCallback(() => r())
    else setTimeout(r, 33)
  })
}

/** Прямоугольник элемента в пикселях видеокадра (видео показано с object-fit: cover) */
function cropRect(video: HTMLVideoElement, el: HTMLElement) {
  const v = video.getBoundingClientRect()
  const r = el.getBoundingClientRect()
  const scale = Math.max(v.width / video.videoWidth, v.height / video.videoHeight)
  const offX = (video.videoWidth * scale - v.width) / 2
  const offY = (video.videoHeight * scale - v.height) / 2
  const x = Math.max(0, (r.left - v.left + offX) / scale)
  const y = Math.max(0, (r.top - v.top + offY) / scale)
  return {
    x,
    y,
    w: Math.min(video.videoWidth - x, r.width / scale),
    h: Math.min(video.videoHeight - y, r.height / scale),
  }
}

function grab(video: HTMLVideoElement, el: HTMLElement, canvas: HTMLCanvasElement, minHeight = 0) {
  const { x, y, w, h } = cropRect(video, el)
  // Tesseract лучше читает символы высотой от ~30 px: мелкое увеличиваем
  const k = minHeight && h < minHeight ? minHeight / h : 1
  canvas.width = Math.round(w * k)
  canvas.height = Math.round(h * k)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(video, x, y, w, h, 0, 0, canvas.width, canvas.height)
  return ctx.getImageData(0, 0, canvas.width, canvas.height)
}

/**
 * Включает камеру и сканирует, пока не найдёт код, не нажмут «Взять» или
 * не вызовут stop(). Промис отклоняется, если камера недоступна.
 *
 * Серия (batch() === true): камера не закрывается, onResult вызывается на каждый
 * новый код. Тот же код подряд повторно не отдаём, пока не попадётся другой.
 * Цифры в серии сами не принимаются, только кнопкой «Взять»: иначе неточное
 * распознавание той же этикетки добавило бы лишний код.
 *
 * Замок (locked() === true): цифры тоже берутся только кнопкой, камера не
 * торопит. Штрихкод по-прежнему берётся сразу: у Code128 есть контрольная сумма.
 */
export async function startScanner(
  ui: ScannerUi,
  onResult: (r: ScanResult) => void,
  batch: () => boolean = () => false,
  locked: () => boolean = () => false,
  openedAt = performance.now(),
): Promise<{ stop(): void; capture(): Promise<Shot> }> {
  const stream = await timeOperation(
    'camera-ready',
    async () => {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: 'environment' },
          // побольше разрешение: штрихкоды бывают мелкие
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
      })
      ui.video.srcObject = stream
      try {
        await ui.video.play()
      } catch (err) {
        // stop() ещё не существует: без этого камера осталась бы включённой
        stream.getTracks().forEach((t) => t.stop())
        ui.video.srcObject = null
        throw err
      }
      return stream
    },
    openedAt,
  )
  const track = stream.getVideoTracks()[0]

  let stopped = false
  const barcodeCanvas = document.createElement('canvas')
  const ocrReads: string[] = []
  // кадры последних распознаваний, до растяжки контраста: для журнала
  const ocrFrames: { digits: string; read: string; frame: HTMLCanvasElement; engine: OcrEngine }[] =
    []
  /** кадр, на котором прочитаны эти цифры (самый свежий), и что на нём прочитано */
  const frameFor = (text: string) => {
    for (let i = ocrFrames.length - 1; i >= 0; i--) {
      const f = ocrFrames[i]
      if (f.digits.includes(text)) return { frame: f.frame, read: f.read, engine: f.engine }
    }
    return {}
  }
  let lastText = '' // последний отданный код — для серии
  let pausedUntil = 0
  let since = performance.now() // для ScanResult.ms

  setupCameraControls(track, ui)
  // Кнопки выбора не должны прыгать под пальцем: Tesseract на соседних кадрах
  // читает строку по-разному. Поэтому показываем самый частый вариант за последние
  // кадры, меняем кнопки не чаще раза в PICK_HOLD_MS и не меняем, пока палец на них
  let shownPick = '' // что сейчас на кнопках
  let shownAt = 0
  let touchUntil = 0
  const groupsOf = new Map<string, string[]>() // последнее разбиение для каждой строки
  const centerOf = new Map<string, string | null>() // число в центре полосы (через тире)
  const dashOf = new Map<string, { groups: string[]; center: string }>() // см. rememberDash
  let multiSince = 0 // когда появился выбор из нескольких чисел
  ui.pick.onpointerdown = () => (touchUntil = performance.now() + PICK_HOLD_MS)
  const hidePick = () => {
    ui.pick.hidden = true
    ui.pick.replaceChildren()
    shownPick = ''
    groupsOf.clear()
    centerOf.clear()
    dashOf.clear()
    multiSince = 0
  }
  hidePick()
  ui.status.textContent = 'Наведи на штрихкод или просто на цифры — их в нижнюю полосу'

  const finish = (r: ScanResult) => {
    if (stopped) return
    r.ms = Math.round(performance.now() - since)
    if (!batch()) {
      stop()
      onResult(r)
      return
    }
    if (r.text === lastText) return
    lastText = r.text
    pausedUntil = performance.now() + BATCH_COOLDOWN_MS
    since = pausedUntil
    ocrReads.length = 0
    ocrFrames.length = 0
    hidePick()
    ui.frame.classList.remove('hit')
    void ui.frame.offsetWidth // перезапуск анимации вспышки
    ui.frame.classList.add('hit')
    onResult(r)
  }
  // выбор человека — осознанный, повтор в серии разрешаем
  const take = (text: string) => {
    lastText = ''
    finish({ text, source: 'ocr', ...frameFor(text) })
  }

  /** Кнопки для распознанной строки: одна «Взять» или «Целиком» + каждое число */
  function showPick(digits: string, groups: string[], center: string | null) {
    // однозначные группы — скорее шум, отдельной кнопкой не предлагаем
    const options = groups.filter((g) => g.length >= 2)
    const key = [digits, center, ...options].join(' ')
    if (key === shownPick) return
    const now = performance.now()
    if (shownPick && (now < touchUntil || now - shownAt < PICK_HOLD_MS)) return
    shownPick = key
    shownAt = now
    const verb = batch() ? 'Добавить' : 'Взять'
    const button = (label: string, text: string, main = false) => {
      const b = document.createElement('button')
      b.className = main ? 'pick-btn main' : 'pick-btn'
      b.textContent = label
      b.onclick = () => take(text)
      return b
    }
    // Главная кнопка всегда внизу, на одном месте; отдельные числа — рядом над ней,
    // и этот ряд растёт вверх. Что бы ни менялось в числах, главная под пальцем
    // не сдвигается (раскладка — в .scan-pick, column-reverse)
    // Числа через тире: главная — число в центре полосы, «Целиком» — среди прочих
    const parts = document.createElement('div')
    parts.className = 'pick-parts'
    let main: HTMLButtonElement
    if (center) {
      main = button(`${verb} ${center}`, center, true)
      parts.append(
        ...options.filter((g) => g !== center).map((g) => button(g, g)),
        button(`Целиком ${digits}`, digits),
      )
    } else {
      main = button(options.length > 1 ? `Целиком ${digits}` : `${verb} ${digits}`, digits, true)
      if (options.length > 1) parts.append(...options.map((g) => button(g, g)))
    }
    ui.pick.replaceChildren(main, parts)
    ui.pick.hidden = false
  }
  const paused = () => performance.now() < pausedUntil

  // штрихкод: кадр за кадром, как можно чаще. Встроенный детектор — на каждом
  // кадре, ZXing — на каждом ZXING_EVERY-м (без встроенного — тоже на каждом)
  const barcodeLoop = async () => {
    const native = await getNativeDetector()
    let n = 0
    while (!stopped) {
      if (ui.video.readyState >= 2 && !paused()) {
        try {
          const img = grab(ui.video, ui.frame, barcodeCanvas)
          let text: string | null = null
          let decoder: BarcodeDecoder = 'native'
          if (native) {
            const [hit] = await native.detect(img).catch((err) => {
              console.warn('BarcodeDetector', err)
              return []
            })
            text = hit?.rawValue || null
          }
          if (!text && (!native || n++ % ZXING_EVERY === 0)) {
            text = await decodeBarcode(img)
            decoder = 'zxing'
          }
          if (text && !stopped) {
            // полоса цифр в тот же момент: цифры под штрихкодом обычно совпадают с
            // кодом, это размеченный пример для журнала
            const frame = document.createElement('canvas')
            grab(ui.video, ui.digitsZone, frame, 64)
            finish({ text, source: 'barcode', frame, decoder })
          }
        } catch (err) {
          console.error('barcode', err)
        }
      }
      await new Promise((r) => setTimeout(r, 30))
    }
  }

  // цифры: Tesseract медленнее, распознаём по кадру за раз и голосуем
  // Два потока распознают полосу по очереди, каждый — свой кадр: совпадения
  // набираются вдвое быстрее. Второй поток подключается, когда загрузится
  // Полосу читает PP-OCR. Tesseract нужен снимку — его потоки грузим следом, в
  // фоне. Если PP-OCR не загрузился, полосу читают два потока Tesseract
  const ocrLoop = async () => {
    if (await livePaddle()) {
      if (stopped) return
      const { PADDLE_THREADS } = await import('./paddle')
      for (let i = 0; i < PADDLE_THREADS; i++) void ocrLane(paddleStrip, 'paddle')
      // снимок: оба потока Tesseract готовы заранее
      void getOcr()
        .then(() => getPhotoOcr())
        .catch((err) => console.warn('tesseract', err))
      return
    }
    let first: Worker
    try {
      first = await getOcr()
    } catch (err) {
      console.error('tesseract', err)
      if (!stopped) ui.status.textContent = 'Распознавание цифр не загрузилось, ищу только штрихкод'
      return
    }
    void ocrLane(tesseractStrip(first), 'tesseract')
    getPhotoOcr().then(
      (w) => void ocrLane(tesseractStrip(w), 'tesseract'),
      (err) => console.warn('second ocr', err),
    )
  }

  const ocrLane = async (reader: StripReader, engine: OcrEngine) => {
    const canvas = document.createElement('canvas')
    while (!stopped) {
      // новый кадр, а не тот же, что уже распознал другой поток
      await nextFrame(ui.video)
      if (stopped) return
      if (ui.video.readyState >= 2 && !paused()) {
        try {
          grab(ui.video, ui.digitsZone, canvas, 64)
          const frame = copyCanvas(canvas) // recognizeDigits растягивает контраст на месте
          const read = await recognizeDigits(canvas, reader)
          if (stopped) return
          if (read) {
            ocrFrames.push({ digits: read.digits, read: read.groups.join(' '), frame, engine })
            if (ocrFrames.length > OCR_WINDOW) ocrFrames.shift()
          }
          // в серии цифры уже добавленного кода не предлагаем
          if (read && !(batch() && read.digits === lastText) && !paused()) {
            const { digits, groups, center } = rememberDash(dashOf, read)
            ocrReads.push(digits)
            if (ocrReads.length > OCR_WINDOW) ocrReads.shift()
            const votes = ocrReads.filter((d) => d === digits).length
            groupsOf.set(digits, groups)
            centerOf.set(digits, center)
            // на кнопках — самый частый вариант; при равенстве — более длинный
            // (обрезанная краем строка короче), затем более свежий
            const count = (x: string) => ocrReads.filter((r) => r === x).length
            const leader = [...ocrReads].reverse().reduce((best, d) => {
              const [cd, cb] = [count(d), count(best)]
              return cd > cb || (cd === cb && d.length > best.length) ? d : best
            })
            showPick(leader, groupsOf.get(leader) ?? [leader], centerOf.get(leader) ?? null)
            const oneCode = groups.length === 1
            const need = oneCode ? OCR_AGREE : OCR_AGREE_MULTI
            if (!batch() && locked()) {
              ui.status.textContent = `Замок: цифры ${digits} — нажми кнопку, когда всё верно`
            } else if (!batch()) {
              ui.status.textContent = oneCode
                ? `Цифры: ${digits} (${votes}/${need})`
                : center
                  ? `Несколько чисел: выбери нужное или возьму ${center} (${votes}/${need})`
                  : `Несколько чисел: выбери нужное или возьму целиком (${votes}/${need})`
              // обрезанная строка (край полосы срезал число) входит в более длинную,
              // прочитанную на соседних кадрах: такую сами не берём
              const truncated = ocrReads.some((r) => r.length > digits.length && r.includes(digits))
              // пока палец на кнопках, сами ничего не берём
              const now = performance.now()
              if (!oneCode) multiSince ||= now
              const early = !oneCode && now - multiSince < OCR_MULTI_MIN_MS
              if (votes >= need && !truncated && !early && now >= touchUntil)
                finish({ text: center ?? digits, source: 'ocr', ...frameFor(center ?? digits) })
            }
          }
        } catch (err) {
          console.error('tesseract', err)
        }
      }
    }
  }

  void barcodeLoop()
  void ocrLoop()

  function stop() {
    if (stopped) return
    stopped = true
    stream.getTracks().forEach((t) => t.stop())
    ui.video.srcObject = null
  }

  /**
   * Снимок и область рамки на нём. Где есть ImageCapture (Chrome на Android),
   * берём полноразмерное фото с камеры: оно намного чётче кадра видео.
   */
  async function capture(): Promise<Shot> {
    const { videoWidth: vw, videoHeight: vh } = ui.video
    const frame = cropRect(ui.video, ui.frame)
    type ImageCaptureCtor = new (t: MediaStreamTrack) => { takePhoto(): Promise<Blob> }
    const IC = (window as unknown as { ImageCapture?: ImageCaptureCtor }).ImageCapture
    let canvas: HTMLCanvasElement | null = null
    if (IC && track.readyState === 'live') {
      try {
        canvas = await fileToPhotoCanvas(await new IC(track).takePhoto())
      } catch (err) {
        console.warn('takePhoto', err)
      }
    }
    canvas ??= toPhotoCanvas(ui.video, vw, vh)
    return { canvas, region: mapRegion(frame, vw, vh, canvas.width, canvas.height) }
  }

  return { stop, capture }
}

/** Фонарик и зум, если камера их поддерживает (обычно Chrome на Android) */
function setupCameraControls(track: MediaStreamTrack, ui: ScannerUi) {
  type Caps = MediaTrackCapabilities & {
    torch?: boolean
    zoom?: { min: number; max: number }
  }
  const caps: Caps = track.getCapabilities?.() ?? {}
  const apply = (c: Record<string, unknown>) =>
    track.applyConstraints({ advanced: [c as MediaTrackConstraintSet] }).catch(() => {})

  // непрерывная автофокусировка помогает с мелкими кодами вблизи
  void apply({ focusMode: 'continuous' })

  ui.torch.hidden = !caps.torch
  let torch = false
  ui.torch.setAttribute('aria-pressed', 'false')
  ui.torch.onclick = () => {
    torch = !torch
    ui.torch.setAttribute('aria-pressed', String(torch))
    void apply({ torch })
  }

  const zoom = caps.zoom
  ui.zoom.hidden = !zoom || zoom.max < 1.5
  if (!zoom) return
  const steps = [1, 2, 3].filter((z) => z >= zoom.min && z <= zoom.max)
  let i = 0
  ui.zoom.textContent = '1×'
  ui.zoom.onclick = () => {
    i = (i + 1) % steps.length
    ui.zoom.textContent = `${steps[i]}×`
    void apply({ zoom: steps[i] })
  }
}
