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
  symbols?: { text: string; bbox: Box }[]
}

export interface FoundNumber extends Box {
  text: string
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
 * отбрасываем: это номера пунктов списка, даты и прочий шум.
 */
export function extractNumbers(words: OcrWord[], minDigits = 3): FoundNumber[] {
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
      // «111», «1111» — обычно маркеры списка «•» или полоски, а не число
      const junk = digits <= 4 && /^(\d)\1+$/.test(text)
      if (digits >= minDigits && !junk) out.push({ text, ...cur.box })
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
