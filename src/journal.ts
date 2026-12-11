// Журнал диктовок: что сказали, что распознали, верно ли. Хранится в IndexedDB
// на устройстве, выгружается в JSON (вместе со звуком), чтобы разбирать ошибки
// и сравнивать настройки или модели на одних и тех же записях.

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

const DB_NAME = 'vocade-journal'
const STORE = 'entries'

let dbPromise: Promise<IDBDatabase> | null = null

function db(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () =>
      req.result.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true })
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  return dbPromise
}

async function run<T>(
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const store = (await db()).transaction(STORE, mode).objectStore(STORE)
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
  await run('readwrite', (s) => s.clear())
}

/** Весь журнал одним JSON-файлом, звук — base64 WAV внутри */
export async function exportJournal(): Promise<Blob> {
  const entries = await listEntries()
  const out = await Promise.all(
    entries.map(async ({ audio, ...e }) => ({
      ...e,
      time: new Date(e.at).toISOString(),
      audio: audio ? await blobToBase64(audio) : undefined,
    })),
  )
  const json = JSON.stringify(
    { app: 'vocade', exportedAt: new Date().toISOString(), entries: out },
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
