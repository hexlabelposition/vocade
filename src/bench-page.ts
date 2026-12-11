// Страница бенчмарка (bench.html). Параметры адреса:
//   ?auto — запустить сразу (так делает bun run bench)
//   &journal=<url> — добавить кадры из экспорта журнала
//   &only=journal — только журнал, без синтетики
// Результат кладётся в window.__bench, ошибка — в window.__benchError.
import { formatResults, journalSet, runBench, synthSet, type Sample } from './bench'

const out = document.getElementById('out')!
const file = document.getElementById('file') as HTMLInputElement
const params = new URLSearchParams(location.search)
const w = window as unknown as { __bench?: unknown; __benchText?: string; __benchError?: string }

const synth = params.get('only') === 'journal' ? [] : synthSet()
document.getElementById('samples')!.append(...synth.slice(0, 40).map((s) => s.canvas))

async function run(journal: unknown) {
  out.textContent = 'Готовлю…'
  const samples: Sample[] = [...synth]
  if (journal) samples.push(...(await journalSet(journal as Parameters<typeof journalSet>[0])))
  const results = await runBench(samples, undefined, (m) => (out.textContent = m))
  out.textContent =
    formatResults(results) +
    '\n\nОшибки:\n' +
    results
      .flatMap((r) => r.misses.map((m) => `${r.engine} [${m.group}] ${m.truth} → ${m.read || '—'}`))
      .join('\n')
  w.__bench = results
  w.__benchText = formatResults(results)
}

const fail = (err: unknown) => {
  w.__benchError = String(err)
  out.textContent = `Ошибка: ${err}`
}

document.getElementById('run')!.onclick = async () => {
  const f = file.files?.[0]
  run(f ? JSON.parse(await f.text()) : null).catch(fail)
}

if (params.has('auto')) {
  const url = params.get('journal')
  ;(url ? fetch(url).then((r) => r.json()) : Promise.resolve(null)).then(run).catch(fail)
}
