// bun run bench [экспорт-журнала.json] [--only-journal]
// Поднимает Vite, открывает bench.html в headless Chrome и печатает точность и
// время распознавания полосы цифр. Chrome — системный (переменная CHROME, если
// он не находится сам). Управление по DevTools Protocol, без зависимостей.

import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createServer } from 'vite'

const args = process.argv.slice(2)
const journal = args.find((a) => !a.startsWith('--'))
const onlyJournal = args.includes('--only-journal')

const chromeBin =
  process.env.CHROME ??
  ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser'].find(
    (b) => spawnSync('which', [b]).status === 0,
  )
if (!chromeBin) throw new Error('Chrome не найден: укажи путь в переменной CHROME')

const journalPath = journal ? resolve(journal) : null
const server = await createServer({
  logLevel: 'error',
  server: {
    port: 0,
    // экспорт журнала лежит где угодно: Vite отдаёт его через /@fs/
    fs: journalPath ? { allow: [process.cwd(), dirname(journalPath)] } : undefined,
  },
})
await server.listen()
const base = server.resolvedUrls!.local[0] // http://localhost:PORT/vocade/
const query = new URLSearchParams({ auto: '' })
if (journalPath) query.set('journal', `${base}@fs${journalPath}`)
if (onlyJournal) query.set('only', 'journal')
const url = `${base}bench.html?${query}`

const port = 9300 + Math.floor(Math.random() * 600)
const profile = mkdtempSync(join(tmpdir(), 'vocade-bench-'))
const chrome = spawn(
  chromeBin,
  [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    'about:blank',
  ],
  { stdio: 'ignore' },
)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

try {
  let wsUrl = ''
  for (let i = 0; i < 100 && !wsUrl; i++) {
    await sleep(100)
    try {
      const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as {
        type: string
        webSocketDebuggerUrl: string
      }[]
      wsUrl = list.find((t) => t.type === 'page')?.webSocketDebuggerUrl ?? ''
    } catch {
      /* Chrome ещё стартует */
    }
  }
  if (!wsUrl) throw new Error('Chrome не ответил по DevTools Protocol')

  const ws = new WebSocket(wsUrl)
  await new Promise((r) => (ws.onopen = r))
  let seq = 0
  const pending = new Map<number, (v: unknown) => void>()
  ws.onmessage = (m) => {
    const d = JSON.parse(String(m.data))
    if (d.id) pending.get(d.id)?.(d.result)
    if (d.method === 'Runtime.exceptionThrown')
      console.error('ошибка на странице:', d.params.exceptionDetails.exception?.description)
  }
  const send = (method: string, params = {}) =>
    new Promise<any>((r) => {
      const id = ++seq
      pending.set(id, r)
      ws.send(JSON.stringify({ id, method, params }))
    })
  const evaluate = async (expression: string) =>
    (await send('Runtime.evaluate', { expression, returnByValue: true })).result?.value

  await send('Runtime.enable')
  await send('Page.navigate', { url })
  let last = ''
  for (;;) {
    await sleep(500)
    const err = await evaluate('window.__benchError')
    if (err) throw new Error(err)
    const text = await evaluate('window.__benchText')
    if (text) {
      console.log(text)
      break
    }
    const progress = await evaluate(`document.getElementById('out')?.textContent`)
    if (progress && progress !== last && process.stderr.isTTY)
      process.stderr.write(`\r${(last = progress).padEnd(40)}`)
  }
  if (process.stderr.isTTY) process.stderr.write('\r'.padEnd(41) + '\r')
  ws.close()
} finally {
  // профиль удаляем, когда Chrome закончил в него писать
  const exited = new Promise((r) => chrome.once('exit', r))
  chrome.kill()
  await exited
  await server.close()
  rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
}
