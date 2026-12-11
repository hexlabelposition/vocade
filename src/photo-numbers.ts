// Числа на снимке: из слов, которые нашёл Tesseract, достаём числа с их
// прямоугольниками и группируем по строкам (для «все слева» / «все справа»).
// Без зависимостей от DOM, чтобы проверять тестами.

export interface Box {
  x0: number
  y0: number
  x1: number
  y1: number
}

export interface OcrWord {
  text: string
  bbox: Box
  /** уверенность Tesseract в слове, 0…100 */
  confidence?: number
  symbols?: { text: string; bbox: Box }[]
}

export interface FoundNumber extends Box {
  text: string
  /** уверенность Tesseract в слове, из которого взято число */
  conf?: number
}

// в словах, которые в основном из цифр, это почти наверняка цифры
const LOOKALIKE: Record<string, string> = { O: '0', o: '0', D: '0', I: '1', l: '1', '|': '1' }

const union = (a: Box, b: Box): Box => ({
  x0: Math.min(a.x0, b.x0),
  y0: Math.min(a.y0, b.y0),
  x1: Math.max(a.x1, b.x1),
  y1: Math.max(a.y1, b.y1),
})

/**
 * Числа из слов. Число — подряд идущие цифры, внутри может быть «/» (805/12).
 * Всё остальное (пробел, тире, буквы) разделяет числа. Короче minDigits цифр
 * отбрасываем: одиночные цифры — это номера пунктов списка и прочий шум.
 */
export function extractNumbers(words: OcrWord[], minDigits = 2): FoundNumber[] {
  const out: FoundNumber[] = []
  for (const w of words) {
    const syms = w.symbols?.length ? w.symbols : [{ text: w.text, bbox: w.bbox }]
    // слово без посимвольных рамок: делим его рамку поровну между символами
    const chars =
      syms.length === 1 && syms[0].text.length > 1
        ? [...syms[0].text].map((text, i, all) => {
            const { x0, x1, y0, y1 } = syms[0].bbox
            const step = (x1 - x0) / all.length
            return { text, bbox: { x0: x0 + i * step, x1: x0 + (i + 1) * step, y0, y1 } }
          })
        : syms
    const digits = chars.filter((c) => /\d/.test(c.text)).length
    const fixLookalikes = chars.length > 0 && digits / chars.length >= 0.6

    let cur: { text: string; box: Box } | null = null
    const flush = () => {
      if (!cur) return
      const text = cur.text.replace(/^\/+|\/+$/g, '')
      const digits = text.match(/\d/g)?.length ?? 0
      // «11», «111» — так читаются маркеры списка «•» и полоски, а не число.
      // Другие повторы («77», «333») — обычные числа, их не трогаем
      const junk = /^1{2,4}$/.test(text)
      if (digits >= minDigits && !junk) out.push({ text, ...cur.box, conf: w.confidence })
      cur = null
    }
    for (const c of chars) {
      const ch = fixLookalikes ? (LOOKALIKE[c.text] ?? c.text) : c.text
      if (/^[0-9/]$/.test(ch)) {
        cur = cur ? { text: cur.text + ch, box: union(cur.box, c.bbox) } : { text: ch, box: c.bbox }
      } else {
        flush()
      }
    }
    flush()
  }
  return out
}

/**
 * Группирует числа в строки по вертикали: в одну строку попадают числа, центры
 * которых по высоте отличаются меньше чем на половину высоты числа. Строки сверху
 * вниз, внутри строки — слева направо.
 */
export function groupRows<T extends Box>(items: T[]): T[][] {
  const rows: { cy: number; h: number; items: T[] }[] = []
  const sorted = [...items].sort((a, b) => a.y0 + a.y1 - (b.y0 + b.y1))
  for (const it of sorted) {
    const cy = (it.y0 + it.y1) / 2
    const h = it.y1 - it.y0
    const row = rows.find((r) => Math.abs(r.cy - cy) < Math.max(r.h, h) * 0.5)
    if (row) {
      row.items.push(it)
      row.cy = row.items.reduce((s, x) => s + (x.y0 + x.y1) / 2, 0) / row.items.length
      row.h = Math.max(row.h, h)
    } else {
      rows.push({ cy, h, items: [it] })
    }
  }
  return rows.sort((a, b) => a.cy - b.cy).map((r) => r.items.sort((a, b) => a.x0 - b.x0))
}

/**
 * Группы цифр в распознанной строке: «70 4607123456» → ["70", "4607123456"].
 * Разделитель — всё, что не цифра (пробел, тире).
 */
export function digitGroups(text: string): string[] {
  return text.split(/\D+/).filter(Boolean)
}

/**
 * Похоже на один код, разбитый на группы («12 34 56 78»): все группы почти
 * одинаковой длины. Тогда строку можно брать целиком без вопросов. Группы разной
 * длины («70» и «4607123456») — скорее разные числа, тут выбирает человек.
 */
export function looksLikeOneCode(groups: string[]): boolean {
  if (groups.length <= 1) return true
  const lens = groups.map((g) => g.length)
  return Math.max(...lens) - Math.min(...lens) <= 1
}

/**
 * Строка из нескольких чисел через тире («1234-56789»): тире — надёжный
 * разделитель, в отличие от пробела (коды из пар цифр «12 34 56 78» Tesseract
 * читает с неровными пробелами). Возвращает части (цифры каждой, пробелы внутри
 * части склеиваются) и ту, что ближе всех к середине полосы шириной width, —
 * на неё человек и навёл камеру. null, если тире между цифрами нет.
 */
export function dashParts(
  words: OcrWord[],
  width: number,
): { parts: string[]; center: string } | null {
  const chars: { c: string; x: number }[] = []
  for (const w of [...words].sort((a, b) => a.bbox.x0 - b.bbox.x0)) {
    const text = [...w.text]
    const sym = w.symbols?.length === text.length ? w.symbols : null
    const step = (w.bbox.x1 - w.bbox.x0) / Math.max(1, text.length)
    text.forEach((c, i) => {
      const x = sym ? (sym[i].bbox.x0 + sym[i].bbox.x1) / 2 : w.bbox.x0 + step * (i + 0.5)
      chars.push({ c, x })
    })
  }
  const segs: { digits: string; xs: number[] }[] = [{ digits: '', xs: [] }]
  for (const { c, x } of chars) {
    if (c === '-') segs.push({ digits: '', xs: [] })
    else if (/\d/.test(c)) {
      segs[segs.length - 1].digits += c
      segs[segs.length - 1].xs.push(x)
    }
  }
  const parts = segs.filter((s) => s.digits)
  if (parts.length < 2) return null
  const mid = width / 2
  const dist = (s: (typeof parts)[number]) =>
    Math.abs(s.xs.reduce((a, b) => a + b, 0) / s.xs.length - mid)
  const center = parts.reduce((best, s) => (dist(s) < dist(best) ? s : best))
  return { parts: parts.map((s) => s.digits), center: center.digits }
}

export interface StripRead {
  /** все цифры строки подряд — по ним голосуют кадры */
  digits: string
  groups: string[]
  /** число у середины полосы, если строка через тире */
  center: string | null
}

/**
 * Тире на соседних кадрах. Распознаватель иногда теряет тире на отдельном
 * кадре (PP-OCR вблизи монитора: «07123456  123» вместо «07123456 - 123»), а
 * голоса считаются по цифрам подряд — у кадров с тире и без него они одни и те
 * же. Без памяти такой кадр стирал центр, и бралась вся строка склеенной. Если
 * у этих цифр тире уже видели, строка — через тире. memory — на сеанс сканера.
 */
export function rememberDash(
  memory: Map<string, { groups: string[]; center: string }>,
  read: StripRead,
): StripRead {
  if (read.center) memory.set(read.digits, { groups: read.groups, center: read.center })
  const seen = memory.get(read.digits)
  return seen ? { digits: read.digits, ...seen } : read
}

const overlaps = (a: Box, b: Box) =>
  Math.min(a.x1, b.x1) > Math.max(a.x0, b.x0) && Math.min(a.y1, b.y1) > Math.max(a.y0, b.y0)

/** n лучше m: больше цифр (обрывок «348» хуже целого «4237057348»), при равной длине — увереннее */
const better = (n: FoundNumber, m: FoundNumber) =>
  n.text.length !== m.text.length ? n.text.length > m.text.length : (n.conf ?? 0) > (m.conf ?? 0)

/**
 * Объединяет числа из двух проходов распознавания. Если рамки пересекаются, это
 * одно и то же место: оставляем лучшее прочтение (см. better).
 */
export function mergeReads(a: FoundNumber[], b: FoundNumber[]): FoundNumber[] {
  const out = [...a]
  for (const n of b) {
    const clash = out.filter((m) => overlaps(m, n))
    if (!clash.length) out.push(n)
    else if (clash.every((m) => better(n, m))) {
      for (const m of clash) out.splice(out.indexOf(m), 1)
      out.push(n)
    }
  }
  return out
}

/**
 * Одиночные цифры оставляем, только если в их строке есть числа длиннее
 * («5» в «5 63 84 75»). Одиночная цифра в своей строке — почти всегда буква или
 * значок интерфейса, прочитанный как цифра.
 */
export function dropLoneDigits(nums: FoundNumber[]): FoundNumber[] {
  const digits = (n: FoundNumber) => n.text.replace(/\D/g, '').length
  return groupRows(nums)
    .filter((row) => row.some((n) => digits(n) > 1))
    .flat()
}
