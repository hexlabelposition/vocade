// Настоящая камера и распознаватели, синтетическое видео вместо устройства.
// Без новых зависимостей: Chrome + ffmpeg, управление по DevTools Protocol.
import { spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import JsBarcode from 'jsbarcode'
import { build, createServer, preview } from 'vite'

const args = process.argv.slice(2)
if (args.some((arg) => !['--dev', '--preview'].includes(arg)) || args.length > 1)
  throw new Error('Использование: bun run e2e [--dev | --preview]; без флага — оба режима')
const chromeBin =
  process.env.CHROME ??
  ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser'].find(
    (bin) => spawnSync('which', [bin]).status === 0,
  )
if (!chromeBin) throw new Error('Chrome не найден: укажи путь в CHROME')
if (spawnSync('ffmpeg', ['-version']).status !== 0) throw new Error('Нужен ffmpeg в PATH')

const scenarios = [
  { name: 'code128', text: '4607123456', expected: '4607123456', kind: 'barcode' },
  { name: 'digits', text: '4607123456', expected: '4607123456', kind: 'ocr' },
  { name: 'dash', text: '12-46071234-56', expected: '46071234', kind: 'ocr' },
] as const
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const root = mkdtempSync(join(tmpdir(), 'vocade-e2e-'))

// 720×1280, 30 к/с: при viewport 360×640 цифры попадают в нижнюю полосу рамки.
// Штрихи генерирует тот же Code128-кодировщик, которым приложение показывает коды.
function makeVideo(scenario: (typeof scenarios)[number]) {
  const pixels = Buffer.alloc(720 * 1280 * 3, 255)
  if (scenario.kind === 'barcode') {
    const encoded = {} as { encodings: { data: string }[] }
    JsBarcode(encoded, scenario.text, { format: 'CODE128' })
    const bars = encoded.encodings.map((encoding) => encoding.data).join('')
    // getUserMedia может обрезать 1280 до 1080; object-fit: cover тогда срежет
    // ещё и края по горизонтали. Оставляем штрихкоду белые поля внутри рамки.
    const scale = Math.floor(420 / bars.length)
    const left = Math.floor((720 - bars.length * scale) / 2)
    for (let x = 0; x < bars.length; x++) {
      if (bars[x] !== '1') continue
      for (let y = 390; y < 600; y++) {
        const start = (y * 720 + left + x * scale) * 3
        pixels.fill(0, start, start + scale * 3)
      }
    }
  }
  const image = join(root, `${scenario.name}.ppm`)
  writeFileSync(image, Buffer.concat([Buffer.from('P6\n720 1280\n255\n'), pixels]))
  const video = join(root, `${scenario.name}.y4m`)
  const result = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-loop',
      '1',
      '-i',
      image,
      '-vf',
      `drawtext=text=${scenario.text}:fontsize=44:fontcolor=black:x=(w-text_w)/2:y=724`,
      '-frames:v',
      '30',
      '-r',
      '30',
      '-pix_fmt',
      'yuv420p',
      video,
    ],
    { encoding: 'utf8' },
  )
  if (result.status !== 0) throw new Error(`ffmpeg: ${result.stderr || result.error}`)
  return video
}

async function runScenario(base: string, mode: string, scenario: (typeof scenarios)[number]) {
  const profile = join(root, `${mode}-${scenario.name}`)
  const chrome = spawn(
    chromeBin!,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      `--use-file-for-fake-video-capture=${join(root, `${scenario.name}.y4m`)}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  )
  let chromeLog = ''
  chrome.stderr.on('data', (data) => {
    chromeLog = (chromeLog + data).slice(-6000)
  })
  let launchError: Error | undefined
  chrome.on('error', (error) => {
    launchError = error
  })
  let ws: WebSocket | undefined
  let diagnose: (() => Promise<void>) | undefined
  const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>()
  let seq = 0
  const errors: string[] = []
  try {
    const activePort = join(profile, 'DevToolsActivePort')
    const startupDeadline = Date.now() + 15000
    while (!existsSync(activePort)) {
      if (launchError) throw launchError
      if (chrome.exitCode !== null || Date.now() > startupDeadline)
        throw new Error(`Chrome не запустился: ${chromeLog}`)
      await sleep(100)
    }
    const port = readFileSync(activePort, 'utf8').split('\n')[0]
    const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as {
      type: string
      webSocketDebuggerUrl: string
    }[]
    const target = targets.find((item) => item.type === 'page')
    if (!target) throw new Error('Chrome не создал страницу')
    const socket = (ws = new WebSocket(target.webSocketDebuggerUrl))
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve()
      socket.onerror = () => reject(new Error('Ошибка подключения к Chrome'))
    })
    socket.onclose = () => {
      for (const command of pending.values()) command.reject(new Error('Chrome отключился'))
      pending.clear()
    }
    socket.onmessage = (message) => {
      const data = JSON.parse(String(message.data))
      if (data.id) {
        const command = pending.get(data.id)
        pending.delete(data.id)
        if (data.error) command?.reject(new Error(JSON.stringify(data.error)))
        else command?.resolve(data.result)
      }
      if (data.method === 'Runtime.exceptionThrown')
        errors.push(
          data.params.exceptionDetails.exception?.description ?? data.params.exceptionDetails.text,
        )
      if (data.method === 'Runtime.consoleAPICalled' && data.params.type === 'error')
        errors.push(
          data.params.args
            .map((arg: { value?: string; description?: string }) => arg.value ?? arg.description)
            .join(' '),
        )
    }
    const send = (method: string, params = {}) =>
      new Promise<any>((resolve, reject) => {
        const id = ++seq
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`CDP: тайм-аут ${method}`))
        }, 15000)
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer)
            resolve(value)
          },
          reject: (error) => {
            clearTimeout(timer)
            reject(error)
          },
        })
        socket.send(JSON.stringify({ id, method, params }))
      })
    const evaluate = async (expression: string) => {
      const response = await send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
      })
      if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails))
      return response.result?.value
    }
    diagnose = async () => {
      const screenshot = await send('Page.captureScreenshot', { format: 'png' })
      const path = join(tmpdir(), `vocade-e2e-${mode}-${scenario.name}-${Date.now()}.png`)
      writeFileSync(path, Buffer.from(screenshot.data, 'base64'))
      console.error(`Кадр при ошибке: ${path}`)
      console.error(
        await evaluate(`({viewport: [innerWidth, innerHeight],
        video: [document.querySelector('#scanVideo').videoWidth, document.querySelector('#scanVideo').videoHeight],
        frame: document.querySelector('#scanFrame').getBoundingClientRect().toJSON()})`),
      )
    }
    const waitFor = async (expression: string, label: string) => {
      const deadline = Date.now() + 60000
      while (Date.now() < deadline) {
        const result = await evaluate(expression)
        if (result) return result
        if (errors.length) throw new Error(errors.join('\n'))
        await sleep(200)
      }
      const state = await evaluate(`({digits: document.querySelector('#digits')?.value,
        status: document.querySelector('#scanStatus')?.textContent,
        choices: document.querySelector('#scanPick')?.textContent})`)
      throw new Error(`Тайм-аут: ${label}; ${JSON.stringify(state)}`)
    }
    await send('Runtime.enable')
    await send('Emulation.setDeviceMetricsOverride', {
      width: 360,
      height: 640,
      deviceScaleFactor: 1,
      mobile: true,
    })
    await send('Page.navigate', { url: base })
    // У каждого сценария чистый профиль: настройки замка/серии и старый журнал не влияют.
    await waitFor(
      `document.querySelector('#scan svg') && document.querySelector('#digits')`,
      'страница',
    )
    const opened = await evaluate(
      `document.querySelector('#digits').value = '9999'; document.querySelector('#scan').click();
       !document.querySelector('#scanner').hidden`,
    )
    if (!opened) throw new Error('Кнопка сканера не открыла камеру')
    // У штрихкода проверяем именно декодер: OCR может загрузиться раньше ZXing.
    // Замок запрещает автоподстановку цифр, но не мешает чтению Code128.
    if (scenario.kind === 'barcode') await evaluate(`document.querySelector('#scanLock').click()`)
    await waitFor(
      `document.querySelector('#scanner').hidden && document.querySelector('#digits').value`,
      'результат камеры',
    )
    const actual = await evaluate(`document.querySelector('#digits').value`)
    if (actual !== scenario.expected)
      throw new Error(`Ожидалось ${scenario.expected}, получено ${actual}`)
    // Штрихкод журналируется после фонового OCR, поэтому ждём запись отдельно от UI.
    const sample = await waitFor(
      `new Promise((resolve, reject) => {
      const request = indexedDB.open('vocade-journal');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('scans')) { db.close(); resolve(null); return; }
        const read = db.transaction('scans').objectStore('scans').getAll();
        read.onerror = () => { db.close(); reject(read.error); };
        read.onsuccess = () => {
          const sample = read.result[0]; db.close();
          resolve(sample ? {...sample, image: {size: sample.image.size, type: sample.image.type}} : null);
        };
      };
    })`,
      'запись журнала',
    )
    if (
      sample.kind !== scenario.kind ||
      sample.taken !== scenario.expected ||
      sample.engine !== 'paddle' ||
      !sample.image.size ||
      !Number.isFinite(sample.ms) ||
      (scenario.kind === 'barcode' && !['native', 'zxing'].includes(sample.decoder))
    )
      throw new Error(`Некорректная запись журнала: ${JSON.stringify(sample)}`)
    if (errors.length) throw new Error(errors.join('\n'))
    if (scenario.name === 'digits') {
      const phases = [
        'app-ready',
        'camera-ready',
        'vosk-load',
        'pp-ocr-load',
        'tesseract-primary-load',
        'tesseract-secondary-load',
      ]
      await waitFor(
        `new Promise((resolve, reject) => {
          const request = indexedDB.open('vocade-journal');
          request.onerror = () => reject(request.error);
          request.onsuccess = () => {
            const db = request.result;
            const read = db.transaction('timings').objectStore('timings').getAll();
            read.onerror = () => { db.close(); reject(read.error); };
            read.onsuccess = () => {
              db.close();
              const seen = new Set(read.result.map((row) => row.phase));
              resolve(${JSON.stringify(phases)}.every((phase) => seen.has(phase)));
            };
          };
        })`,
        'замеры производительности',
      )
      const downloadPath = join(profile, 'downloads')
      mkdirSync(downloadPath)
      await send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath })
      await evaluate(`document.querySelector('#journalBtn').click();
        document.querySelector('#journalExport').click()`)
      const deadline = Date.now() + 15000
      let filename: string | undefined
      while (Date.now() < deadline && !filename) {
        filename = readdirSync(downloadPath).find((name) => name.endsWith('.json'))
        if (!filename) await sleep(100)
      }
      if (!filename) throw new Error('Экспорт журнала не скачался')
      const journal = JSON.parse(readFileSync(join(downloadPath, filename), 'utf8'))
      const timings = journal.timings as {
        phase: string
        ms: number
        session: number
        status: string
      }[]
      // Каждый нужный замер есть хотя бы раз. Лишние (новые фазы, повторная загрузка
      // модели) не ошибка: точное число записей делало бы проверку хрупкой.
      if (
        !Array.isArray(journal.entries) ||
        journal.scans?.[0]?.taken !== scenario.expected ||
        !Array.isArray(timings) ||
        !phases.every((phase) =>
          timings.some(
            (row) =>
              row.phase === phase &&
              row.status === 'ok' &&
              Number.isFinite(row.ms) &&
              row.ms >= 0 &&
              Number.isFinite(row.session) &&
              row.session === timings[0].session,
          ),
        )
      )
        throw new Error(`Некорректный экспорт замеров: ${JSON.stringify(timings)}`)
      console.log(`${mode}/journal: ✓ экспорт сканирования и ${timings.length} замеров`)
    }
    console.log(
      `${mode}/${scenario.name}: ✓ ${actual}; ${sample.engine}; ${sample.decoder ?? 'ocr'}; ${Math.round(sample.ms)} мс`,
    )
  } catch (error) {
    await diagnose?.().catch((diagnosticError) => console.error(diagnosticError))
    throw error
  } finally {
    ws?.close()
    if (chrome.exitCode === null && chrome.signalCode === null && !launchError) {
      const exited = new Promise((resolve) => chrome.once('exit', resolve))
      chrome.kill()
      const force = setTimeout(() => chrome.kill('SIGKILL'), 5000)
      await exited
      clearTimeout(force)
    }
  }
}

try {
  for (const scenario of scenarios) makeVideo(scenario)
  const modes =
    args[0] === '--dev' ? ['dev'] : args[0] === '--preview' ? ['preview'] : ['dev', 'preview']
  for (const mode of modes) {
    // Сборку создаём заново: устаревший dist не должен давать ложный успех.
    if (mode === 'preview') await build({ logLevel: 'error' })
    const server =
      mode === 'dev'
        ? await createServer({ logLevel: 'error', server: { port: 0 } })
        : await preview({ logLevel: 'error', preview: { port: 0, host: '127.0.0.1' } })
    try {
      if ('listen' in server) await server.listen()
      const base = server.resolvedUrls!.local[0]
      for (const scenario of scenarios) await runScenario(base, mode, scenario)
    } finally {
      await server.close()
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
}
