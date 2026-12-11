// Поток для PP-OCR: onnxruntime считает модель здесь, чтобы интерфейс и чтение
// штрихкода не замирали (на телефоне кадр — сотни мс). Свой воркер, а не
// ort.env.wasm.proxy: тот в собранном Vite бандле не стартует.

import * as ort from 'onnxruntime-web/wasm'
import ortWasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url'

export type ToWorker =
  | { type: 'init'; model: string; dict: string }
  | { type: 'run'; id: number; input: Float32Array; w: number; h: number }

export type FromWorker =
  | { type: 'ready' }
  | { type: 'error'; id?: number; message: string }
  /** chars — распознанные символы, steps — шаг CTC каждого и сколько шагов всего */
  | { type: 'result'; id: number; text: string; chars: { c: string; t: number }[]; steps: number }

let session: ort.InferenceSession
let chars: string[] = []
// onnxruntime не любит параллельные run одной сессии: выполняем по очереди
let queue: Promise<unknown> = Promise.resolve()

const post = (m: FromWorker) => self.postMessage(m)

self.onmessage = (e: MessageEvent<ToWorker>) => {
  const m = e.data
  queue = queue
    .then(() => handle(m))
    .catch((err) =>
      post({ type: 'error', id: m.type === 'run' ? m.id : undefined, message: String(err) }),
    )
}

async function handle(m: ToWorker) {
  if (m.type === 'init') {
    ort.env.wasm.wasmPaths = { wasm: ortWasmUrl }
    // потоки wasm нужны SharedArrayBuffer, а он есть только при cross-origin
    // isolation (GitHub Pages её не даёт) — тогда один поток
    ort.env.wasm.numThreads = self.crossOriginIsolated
      ? Math.min(4, navigator.hardwareConcurrency || 1)
      : 1
    const [s, dict] = await Promise.all([
      ort.InferenceSession.create(m.model, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      }),
      fetch(m.dict).then((r) => {
        if (!r.ok) throw new Error(`словарь PP-OCR: ${r.status}`)
        return r.text()
      }),
    ])
    session = s
    const lines = dict.replace(/\r/g, '').split('\n')
    if (lines.at(-1) === '') lines.pop()
    // как в PaddleOCR: blank в начале, пробел в конце (use_space_char)
    chars = ['', ...lines, ' ']
    post({ type: 'ready' })
    return
  }
  const feeds = {
    [session.inputNames[0]]: new ort.Tensor('float32', m.input, [1, 3, m.h, m.w]),
  }
  const out = (await session.run(feeds))[session.outputNames[0]]
  const [, steps, classes] = out.dims as number[]
  const probs = out.data as Float32Array
  // CTC: на каждом шаге самый вероятный класс, повторы схлопываем, blank выкидываем
  let text = ''
  const found: { c: string; t: number }[] = []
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
    if (best !== prev && best !== 0 && chars[best]) {
      text += chars[best]
      found.push({ c: chars[best], t })
    }
    prev = best
  }
  post({ type: 'result', id: m.id, text, chars: found, steps })
}
