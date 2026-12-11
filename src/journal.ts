// Журнал диктовок и сканера: что сказали или сняли, что распознали, верно ли.
// Хранится в IndexedDB на устройстве, выгружается в JSON (вместе со звуком и
// кадрами), чтобы разбирать ошибки и сравнивать настройки или модели на одних и
// тех же записях.

export interface WordInfo {
  word: string
  /** уверенность модели, 0…1 */
  conf: number
}

export interface Entry {
  id: number
  /** время записи, ms since epoch */
  at: number
  /** финальные фразы в том порядке, в каком их выдал распознаватель */
  phrases: string[]
  words: WordInfo[]
  /** цифры, которые получились из фраз */
  recognized: string
  /** true — браузерное шумоподавление/эхоподавление/автоусиление были включены */
  audioProcessing: boolean
  verdict?: 'ok' | 'wrong'
  /** правильные цифры, если verdict === 'wrong' */
  expected?: string
  /** WAV 16 кГц моно */
  audio?: Blob
}

/**
 * Кадр полосы цифр из сканера. Правильный ответ бывает двух видов:
 * - kind 'barcode': штрихкод прочитан (Code128 проверен контрольной суммой), а
 *   цифры под ним обычно те же — готовый размеченный пример, человек не нужен;
 * - kind 'ocr': цифры взяли по распознаванию; верно ли — отмечает человек.
 */
export interface ScanSample {
  id: number
  at: number
  kind: 'barcode' | 'ocr'
  /** полоса цифр как есть, до растяжки контраста (JPEG) */
  image: Blob
  /** что прочитал Tesseract на этом кадре, цифры с пробелами между числами; '' — ничего */
  read: string
  /** что взяли: код со штрихкода или принятые цифры */
  taken: string
  /** сколько мс ушло на считывание (после запуска видео или прошлого кода в серии) */
  ms?: number
  /** кто прочитал штрихкод: встроенный в браузер детектор или ZXing */
  decoder?: 'native' | 'zxing'
  /** чем прочитаны цифры (read); в старых записях нет — это Tesseract */
  engine?: 'paddle' | 'tesseract'
  verdict?: 'ok' | 'wrong'
  /** правильные цифры, если verdict === 'wrong' */
  expected?: string
}

export type TimingPhase =
  | 'app-ready'
  | 'camera-ready'
  | 'vosk-load'
  | 'pp-ocr-load'
  | 'tesseract-primary-load'
  | 'tesseract-secondary-load'

interface TimingSample {
  at: number
  /** Начало навигации. Объединяет замеры одной загрузки страницы. */
  session: number
  phase: TimingPhase
  ms: number
  status: 'ok' | 'error'
  mode: string
  standalone: boolean
}

/** Правильные цифры кадра или null, если неизвестно (цифры ещё не оценены) */
export function scanTruth(s: ScanSample): string | null {
  if (s.kind === 'barcode') return s.taken
  if (s.verdict === 'ok') return s.taken
  if (s.verdict === 'wrong' && s.expected) return s.expected
  return null
}

/** Прочитаны ли правильные цифры: они целиком есть среди чисел прочитанной строки */
export function readMatches(read: string, truth: string): boolean {
  return read.replace(/\D/g, '').includes(truth)
}

const DB_NAME = 'vocade-journal'
const STORE = 'entries'
const SCANS = 'scans'
const TIMINGS = 'timings'
const MAX_TIMINGS = 500
// кадры занимают место (~10–30 КБ): старые удаляем сверх этого числа
const MAX_SCANS = 500

let dbPromise: Promise<IDBDatabase> | null = null

function db(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 3)
    req.onupgradeneeded = () => {
      const names = req.result.objectStoreNames
      if (!names.contains(STORE))
        req.result.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true })
      if (!names.contains(SCANS))
        req.result.createObjectStore(SCANS, { keyPath: 'id', autoIncrement: true })
      if (!names.contains(TIMINGS)) req.result.createObjectStore(TIMINGS, { autoIncrement: true })
    }
    req.onsuccess = () => {
      req.result.onversionchange = () => {
        req.result.close()
        dbPromise = null
      }
      resolve(req.result)
    }
    req.onerror = () => reject(req.error)
  })
  return dbPromise
}

async function run<T>(
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => IDBRequest<T>,
  name = STORE,
): Promise<T> {
  const store = (await db()).transaction(name, mode).objectStore(name)
  return new Promise((resolve, reject) => {
    const req = fn(store)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

export async function addEntry(e: Omit<Entry, 'id'>): Promise<number> {
  return Number(await run('readwrite', (s) => s.add(e)))
}

export async function updateEntry(id: number, patch: Partial<Entry>): Promise<void> {
  const e = await run<Entry | undefined>('readonly', (s) => s.get(id))
  if (!e) return
  await run('readwrite', (s) => s.put({ ...e, ...patch }))
}

export async function deleteEntry(id: number): Promise<void> {
  await run('readwrite', (s) => s.delete(id))
}

/** новые сверху */
export async function listEntries(): Promise<Entry[]> {
  const all = await run<Entry[]>('readonly', (s) => s.getAll())
  return all.reverse()
}

export async function clearEntries(): Promise<void> {
  const tx = (await db()).transaction([STORE, SCANS, TIMINGS], 'readwrite')
  for (const name of [STORE, SCANS, TIMINGS]) tx.objectStore(name).clear()
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error)
  })
}

async function addTiming(sample: TimingSample): Promise<void> {
  const tx = (await db()).transaction(TIMINGS, 'readwrite')
  const store = tx.objectStore(TIMINGS)
  store.add(sample)
  const keys = store.getAllKeys()
  keys.onsuccess = () => {
    for (const key of keys.result.slice(0, Math.max(0, keys.result.length - MAX_TIMINGS)))
      store.delete(key)
  }
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error)
  })
}

export function recordTiming(
  phase: TimingPhase,
  start: number,
  status: TimingSample['status'] = 'ok',
) {
  const sample: TimingSample = {
    at: Date.now(),
    session: performance.timeOrigin,
    phase,
    ms: Math.round(performance.now() - start),
    status,
    mode: import.meta.env.MODE,
    standalone: matchMedia('(display-mode: standalone)').matches,
  }
  // Запись замера не должна задерживать или ломать распознавание.
  void addTiming(sample).catch((err) => console.warn('journal timing', err))
}

export async function timeOperation<T>(
  phase: TimingPhase,
  operation: () => Promise<T>,
  start = performance.now(),
): Promise<T> {
  try {
    const result = await operation()
    recordTiming(phase, start)
    return result
  } catch (err) {
    recordTiming(phase, start, 'error')
    throw err
  }
}

export async function addScan(e: Omit<ScanSample, 'id'>): Promise<number> {
  const id = Number(await run('readwrite', (s) => s.add(e), SCANS))
  // самые старые (меньшие id) — сверх MAX_SCANS
  const keys = await run<IDBValidKey[]>('readonly', (s) => s.getAllKeys(), SCANS)
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_SCANS)))
    await run('readwrite', (s) => s.delete(k), SCANS)
  return id
}

export async function updateScan(id: number, patch: Partial<ScanSample>): Promise<void> {
  const e = await run<ScanSample | undefined>('readonly', (s) => s.get(id), SCANS)
  if (!e) return
  await run('readwrite', (s) => s.put({ ...e, ...patch }), SCANS)
}

export async function deleteScan(id: number): Promise<void> {
  await run('readwrite', (s) => s.delete(id), SCANS)
}

/** новые сверху */
export async function listScans(): Promise<ScanSample[]> {
  const all = await run<ScanSample[]>('readonly', (s) => s.getAll(), SCANS)
  return all.reverse()
}

/** Весь журнал одним JSON-файлом, звук и кадры — base64 (data: URL) внутри */
export async function exportJournal(): Promise<Blob> {
  const [entries, scans, timings] = await Promise.all([
    listEntries(),
    listScans(),
    run<TimingSample[]>('readonly', (s) => s.getAll(), TIMINGS),
  ])
  const out = await Promise.all(
    entries.map(async ({ audio, ...e }) => ({
      ...e,
      time: new Date(e.at).toISOString(),
      audio: audio ? await blobToBase64(audio) : undefined,
    })),
  )
  const scansOut = await Promise.all(
    scans.map(async ({ image, ...e }) => ({
      ...e,
      time: new Date(e.at).toISOString(),
      truth: scanTruth({ image, ...e }),
      image: await blobToBase64(image),
    })),
  )
  const json = JSON.stringify(
    { app: 'vocade', exportedAt: new Date().toISOString(), entries: out, scans: scansOut, timings },
    null,
    1,
  )
  return new Blob([json], { type: 'application/json' })
}

function blobToBase64(b: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result)) // data:audio/wav;base64,...
    r.onerror = () => reject(r.error)
    r.readAsDataURL(b)
  })
}

const WAV_RATE = 16000

/** Пересэмплирует в 16 кГц (столько нужно распознавателям) и кодирует в 16-битный WAV */
export async function encodeWav(samples: Float32Array, sampleRate: number): Promise<Blob> {
  let data = samples
  if (sampleRate !== WAV_RATE && samples.length > 0) {
    const length = Math.ceil((samples.length * WAV_RATE) / sampleRate)
    const ctx = new OfflineAudioContext(1, length, WAV_RATE)
    const buf = ctx.createBuffer(1, samples.length, sampleRate)
    buf.copyToChannel(samples as Float32Array<ArrayBuffer>, 0)
    const src = ctx.createBufferSource()
    src.buffer = buf
    src.connect(ctx.destination)
    src.start()
    data = (await ctx.startRendering()).getChannelData(0)
  }

  const view = new DataView(new ArrayBuffer(44 + data.length * 2))
  const str = (off: number, s: string) =>
    [...s].forEach((c, i) => view.setUint8(off + i, c.charCodeAt(0)))
  str(0, 'RIFF')
  view.setUint32(4, 36 + data.length * 2, true)
  str(8, 'WAVE')
  str(12, 'fmt ')
  view.setUint32(16, 16, true) // размер fmt
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // моно
  view.setUint32(24, WAV_RATE, true)
  view.setUint32(28, WAV_RATE * 2, true) // байт в секунду
  view.setUint16(32, 2, true) // байт на сэмпл
  view.setUint16(34, 16, true) // бит на сэмпл
  str(36, 'data')
  view.setUint32(40, data.length * 2, true)
  for (let i = 0; i < data.length; i++) {
    const v = Math.max(-1, Math.min(1, data[i]))
    view.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true)
  }
  return new Blob([view.buffer], { type: 'audio/wav' })
}
