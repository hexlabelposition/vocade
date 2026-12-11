import {
  dashParts,
  digitGroups,
  dropLoneDigits,
  extractNumbers,
  groupRows,
  looksLikeOneCode,
  mergeReads,
  rememberDash,
  type OcrWord,
} from '../src/photo-numbers.ts'

let fail = 0
let total = 0
function check(name: string, got: unknown, exp: unknown) {
  total++
  if (JSON.stringify(got) !== JSON.stringify(exp)) {
    fail++
    console.log(`FAIL ${name}: ${JSON.stringify(got)}, ждали ${JSON.stringify(exp)}`)
  }
}

// слово с посимвольными рамками: символ шириной 10, слово начинается с x
function word(text: string, x: number, y: number): OcrWord {
  const symbols = [...text].map((t, i) => ({
    text: t,
    bbox: { x0: x + i * 10, x1: x + i * 10 + 10, y0: y, y1: y + 20 },
  }))
  return { text, bbox: { x0: x, x1: x + text.length * 10, y0: y, y1: y + 20 }, symbols }
}
const texts = (words: OcrWord[]) => extractNumbers(words).map((n) => n.text)

// тире, потерянное на одном кадре: строка остаётся через тире
{
  const mem = new Map<string, { groups: string[]; center: string }>()
  const withDash = {
    digits: '460712345612345',
    groups: ['4607123456', '12345'],
    center: '4607123456',
  }
  const lost = { digits: '460712345612345', groups: ['4607123456', '12345'], center: null }
  const glued = { digits: '460712345612345', groups: ['460712345612345'], center: null }
  check('до тире кадр без тире — как есть', rememberDash(mem, lost), lost)
  check('кадр с тире', rememberDash(mem, withDash), withDash)
  check('тире потеряно', rememberDash(mem, lost), withDash)
  check('тире и пробелы потеряны', rememberDash(mem, glued), withDash)
  check(
    'другие цифры не трогает',
    rememberDash(mem, { digits: '1234', groups: ['1234'], center: null }),
    {
      digits: '1234',
      groups: ['1234'],
      center: null,
    },
  )
}

// тире: части и та, что у середины полосы
check('тире, середина справа', dashParts([word('1234-56789', 0, 0)], 160), {
  parts: ['1234', '56789'],
  center: '56789',
})
check('тире, середина слева', dashParts([word('1234-56789', 0, 0)], 60), {
  parts: ['1234', '56789'],
  center: '1234',
})
check(
  'тире отдельным словом, пробелы внутри части',
  dashParts([word('12', 0, 0), word('34', 30, 0), word('-', 60, 0), word('567', 80, 0)], 200),
  {
    parts: ['1234', '567'],
    center: '567',
  },
)
check('без тире — null', dashParts([word('12', 0, 0), word('34', 30, 0)], 100), null)
check('тире на краю — null', dashParts([word('-1234', 0, 0)], 100), null)

check('простое число', texts([word('4607123456', 0, 0)]), ['4607123456'])
check('тире делит', texts([word('123-4567', 0, 0)]), ['123', '4567'])
check('слэш внутри', texts([word('805/12', 0, 0)]), ['805/12'])
check('слэш по краям', texts([word('/805/', 0, 0)]), ['805'])
check('одиночные цифры отброшены, двузначные нет', texts([word('1.', 0, 0), word('12', 30, 0)]), [
  '12',
])
check('буквы делят', texts([word('Заказ№48213', 0, 0)]), ['48213'])
check('похожие буквы в числе', texts([word('46O7l23', 0, 0)]), ['4607123'])
check('маркеры как 111 отброшены', texts([word('111', 0, 0), word('11111111', 40, 0)]), [
  '11111111',
])
check('другие повторы — числа', texts([word('77', 0, 0), word('333', 40, 0)]), ['77', '333'])
check('в обычном слове не трогаем', texts([word('Order', 0, 0)]), [])
check('рамка числа по символам', extractNumbers([word('ab-1234', 100, 0)]), [
  { text: '1234', x0: 130, y0: 0, x1: 170, y1: 20 },
])
check(
  'слово без символов делится поровну',
  extractNumbers([{ text: '1-345', bbox: { x0: 0, x1: 50, y0: 0, y1: 20 } }]),
  [{ text: '345', x0: 20, y0: 0, x1: 50, y1: 20 }],
)

// список: слева номер позиции (отбрасывается) и ненужный код, справа нужный
const page = [
  word('1.', 0, 0),
  word('111222', 40, 2),
  word('9000001', 300, 0),
  word('2.', 0, 40),
  word('333444', 40, 41),
  word('9000002', 300, 39),
  word('3.', 0, 80),
  word('555666', 40, 80),
  word('9000003', 300, 82),
]
const rows = groupRows(extractNumbers(page)).map((r) => r.map((n) => n.text))
check('строки', rows, [
  ['111222', '9000001'],
  ['333444', '9000002'],
  ['555666', '9000003'],
])
check(
  'все справа',
  rows.map((r) => r.at(-1)),
  ['9000001', '9000002', '9000003'],
)

// живое распознавание полосы под штрихкодом
check('группы', digitGroups('70 4607123456\n'), ['70', '4607123456'])
check('группы через тире', digitGroups('123-456'), ['123', '456'])
check('одна группа', digitGroups(' 4607123456 '), ['4607123456'])
check('пары — один код', looksLikeOneCode(digitGroups('12 34 56 78')), true)
check('группы 3 и 4 — один код', looksLikeOneCode(digitGroups('460 7123')), true)
check('одно число — один код', looksLikeOneCode(['4607123456']), true)
check('70 и код — разные числа', looksLikeOneCode(digitGroups('70 4607123456')), false)

// объединение двух проходов
const n = (text: string, x0: number, x1: number, conf = 50) => ({
  text,
  x0,
  x1,
  y0: 0,
  y1: 20,
  conf,
})
check(
  'обрывок уступает целому',
  mergeReads([n('348', 70, 100), n('29', 200, 220)], [n('4237057348', 0, 100)]).map((x) => x.text),
  ['29', '4237057348'],
)
check(
  'при равной длине побеждает уверенное',
  mergeReads([n('1353254389', 0, 100, 40)], [n('4353254399', 0, 100, 80)]).map((x) => x.text),
  ['4353254399'],
)
check(
  'при равной длине и уверенности остаётся первое',
  mergeReads([n('77', 0, 20)], [n('71', 0, 20)]).map((x) => x.text),
  ['77'],
)
check(
  'непересекающиеся складываются',
  mergeReads([n('29', 0, 20)], [n('77', 40, 60)]).map((x) => x.text),
  ['29', '77'],
)

// одиночные цифры: в строке с числами остаются, в своей строке — нет
const row = (y: number, ...texts: string[]) =>
  texts.map((text, i) => ({ text, x0: i * 50, x1: i * 50 + 20, y0: y, y1: y + 20 }))
check(
  'одиночная в строке с числами остаётся, одиночки отдельно — нет',
  dropLoneDigits([...row(0, '5', '63', '84'), ...row(100, '3'), ...row(200, '0', '6')]).map(
    (x) => x.text,
  ),
  ['5', '63', '84'],
)

console.log(fail ? `${fail} провалено` : `все ${total} ок`)
process.exit(fail ? 1 : 0)
