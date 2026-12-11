import './style.css'
import JsBarcode from 'jsbarcode'
import QRCode from 'qrcode'
import {
  Check,
  ChevronLeft,
  ChevronRight,
  createIcons,
  Delete,
  Flashlight,
  Hash,
  Image,
  Keyboard,
  ListPlus,
  Lock,
  LockOpen,
  Play,
  ScanBarcode,
  Trash2,
  X,
  ZoomIn,
} from 'lucide'
import { loadModel, listen, type Listener } from './speech'
import { wordsToDigits } from './numbers'
import { addEntry, addScan, encodeWav, recordTiming, type WordInfo } from './journal'
import { audioProcessing, hideReview, reviewScan, reviewVoice, showReview } from './journal-ui'
import { storage } from './storage'
import { initList, type Format, type Source } from './list'
import type { OcrEngine, ScanResult, Shot } from './scanner'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const input = $<HTMLInputElement>('digits')
const barcodeEl = document.getElementById('barcode') as unknown as SVGSVGElement
const qrEl = $<HTMLDivElement>('qr')
const placeholder = $<HTMLParagraphElement>('placeholder')
const partialEl = $<HTMLParagraphElement>('partial')
const micBtn = $<HTMLButtonElement>('mic')
const micLabel = $<HTMLSpanElement>('micLabel')
const statusEl = $<HTMLParagraphElement>('status')
const formatButtons = document.querySelectorAll<HTMLButtonElement>('[data-format]')

let format: Format = storage.get('format') === 'QR' ? 'QR' : 'CODE128'
let listener: Listener | null = null
/** откуда взялось содержимое поля — для иконки в списке */
let fieldSource: Source = 'manual'

// Code128 кодирует только ASCII, поэтому кириллицу и прочее из поля убираем
const NOT_ASCII = /[^\x20-\x7e]/g

async function render() {
  const value = input.value.replace(NOT_ASCII, '')
  if (input.value !== value) input.value = value

  const empty = value.length === 0
  // пустое поле начинается заново: что дальше введут руками, то и «вручную»
  if (empty) fieldSource = 'manual'
  placeholder.hidden = !empty
  barcodeEl.style.display = !empty && format === 'CODE128' ? '' : 'none'
  qrEl.hidden = empty || format !== 'QR'
  if (empty) return

  if (format === 'CODE128') {
    JsBarcode(barcodeEl, value, {
      format: 'CODE128',
      width: 2,
      height: 110,
      fontSize: 20,
      margin: 12,
      background: '#ffffff',
      lineColor: '#000000',
    })
  } else {
    qrEl.innerHTML = await QRCode.toString(value, {
      type: 'svg',
      margin: 2,
      errorCorrectionLevel: 'M',
    })
  }
}

function setFormat(f: Format) {
  format = f
  storage.set('format', f)
  formatButtons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.format === f)))
  void render()
}

/**
 * Одна запись с микрофона (от «Говорить» до остановки). Vosk режет речь на фразы
 * по паузам, и раньше каждая фраза превращалась в цифры отдельно: «восемьдесят…
 * пять» с паузой давало 80 + 5 = 805. Теперь все фразы сессии разбираются вместе.
 */
interface Session {
  /** что было в поле до начала записи (или после ручной правки во время неё) */
  base: string
  /** фразы после base — их разбираем вместе */
  merge: string[]
  /** все фразы и слова сессии — для журнала */
  phrases: string[]
  words: WordInfo[]
  audioProcessing: boolean
}

let session: Session | null = null

function onPhrase(s: Session, text: string, words: WordInfo[]) {
  s.phrases.push(text)
  s.words.push(...words)
  s.merge.push(text)
  const value = s.base + wordsToDigits(s.merge.join(' '))
  if (value === input.value) return
  input.value = value
  void render()
  fieldSource = 'voice'
  navigator.vibrate?.(30)
}

/** Поле поменяли руками во время записи: склеиваем дальше уже от нового значения */
function onManualEdit() {
  if (!session) return
  session.base = input.value
  session.merge = []
}

async function saveToJournal(s: Session, audio: Float32Array, sampleRate: number) {
  if (session === s) session = null
  // пустые записи (автостоп, ничего не сказали) не сохраняем
  if (!s.phrases.length) return
  const recognized = wordsToDigits(s.phrases.join(' '))
  try {
    const id = await addEntry({
      at: Date.now(),
      phrases: s.phrases,
      words: s.words,
      recognized,
      audioProcessing: s.audioProcessing,
      audio: audio.length ? await encodeWav(audio, sampleRate) : undefined,
    })
    // если пользователь уже начал новую запись, карточку старой не показываем
    if (session) return
    showReview(s.phrases.join(' | '), recognized, reviewVoice(id), (expected) => {
      // исправляем и поле, если оно ещё не менялось после этой записи
      if (input.value === s.base + recognized) {
        input.value = s.base + expected
        void render()
      }
    })
  } catch (err) {
    console.error('journal', err)
  }
}

/**
 * Кадр полосы цифр — в журнал сканера. У штрихкода цифры под ним Tesseract
 * читает уже здесь, в фоне: так видно, насколько он справляется
 */
async function saveScan(
  { text, source, frame, read, ms, decoder, engine }: ScanResult & { frame: HTMLCanvasElement },
  readDigits: (f: HTMLCanvasElement) => Promise<{ read: string; engine: OcrEngine }>,
): Promise<number | null> {
  const kind = source === 'barcode' ? 'barcode' : 'ocr'
  // штрихкод с буквами по цифрам не проверить
  if (kind === 'barcode' && !/^\d{4,24}$/.test(text)) return null
  try {
    const image = await new Promise<Blob | null>((r) => frame.toBlob(r, 'image/jpeg', 0.9))
    if (!image) return null
    // у штрихкода цифры на кадре ещё не читали — читаем тем же, чем сканер
    const ocr = read === undefined ? await readDigits(frame) : { read, engine }
    return await addScan({
      at: Date.now(),
      kind,
      image,
      read: ocr.read,
      engine: ocr.engine,
      taken: text,
      ms,
      decoder,
    })
  } catch (err) {
    console.error('journal', err)
    return null
  }
}

// --- UI события ---
formatButtons.forEach((b) =>
  b.addEventListener('click', () => setFormat(b.dataset.format as Format)),
)
// --- клавиатура ---
// По умолчанию поле открывает цифровую клавиатуру (inputmode="numeric"), кнопки
// ниже открывают нужную явно. Клавиатура меняется только при новом фокусе, поэтому
// сначала снимаем фокус. Всё синхронно в обработчике клика: иначе iOS не откроет
// клавиатуру.
function openKeyboard(mode: 'numeric' | 'text') {
  input.blur()
  input.inputMode = mode
  input.focus()
  // курсор в конец: обычно дописываем, например «/12» к номеру
  const end = input.value.length
  input.setSelectionRange(end, end)
}
for (const [id, mode] of [
  ['kbdDigits', 'numeric'],
  ['kbdText', 'text'],
] as const) {
  const btn = $(id)
  // не даём кнопке забрать фокус у поля на pointerdown (см. micBtn ниже)
  btn.addEventListener('pointerdown', (e) => e.preventDefault())
  btn.addEventListener('click', () => openKeyboard(mode))
}
// после закрытия клавиатуры тап по полю снова открывает цифры
input.addEventListener('blur', () => {
  input.inputMode = 'numeric'
})

input.addEventListener('input', () => {
  void render()
  onManualEdit()
})
$('backspace').addEventListener('click', () => {
  input.value = input.value.slice(0, -1)
  void render()
  onManualEdit()
})
function clearField() {
  input.value = ''
  partialEl.innerHTML = '&nbsp;'
  void render()
  onManualEdit()
  hideReview()
}
$('clear').addEventListener('click', () => {
  clearField()
  list.onFieldCleared()
})

const list = initList({
  field: () => ({ code: input.value, source: fieldSource }),
  setField(code, source) {
    input.value = code
    void render()
    fieldSource = source
    onManualEdit()
    hideReview()
  },
  clearField,
  format: () => format,
  status: (text) => {
    partialEl.textContent = text
  },
})

function resetMic() {
  listener = null
  micBtn.classList.remove('on')
  micLabel.textContent = 'Говорить'
}

// Тап по кнопке при открытой клавиатуре сначала снимает фокус с поля, клавиатура
// закрывается, и кнопка уезжает вниз из-под пальца — клик теряется. Поэтому фокус
// на pointerdown не трогаем, а клавиатуру закрываем уже в обработчике клика.
micBtn.addEventListener('pointerdown', (e) => e.preventDefault())

let starting = false // ждём разрешения на микрофон, повторные тапы игнорируем

micBtn.addEventListener('click', async () => {
  input.blur()
  if (starting) return
  if (listener) {
    listener.stop()
    resetMic()
    partialEl.innerHTML = '&nbsp;'
    return
  }
  starting = true
  hideReview()
  const s: Session = {
    base: input.value,
    merge: [],
    phrases: [],
    words: [],
    audioProcessing: audioProcessing(),
  }
  session = s
  try {
    // модель может ещё грузиться: listen() включает микрофон сразу и копит звук,
    // а распознаёт, как только модель будет готова
    listener = await listen({
      audioProcessing: s.audioProcessing,
      // пустые partial приходят и после финального результата — не затираем им текст
      onPartial: (t) => {
        if (t) partialEl.textContent = t
      },
      onFinal: (t, words) => {
        partialEl.textContent = s.phrases.concat(t).join(' ')
        onPhrase(s, t, words)
      },
      // распознанный текст оставляем на экране, чтобы было видно, что услышано
      onAutoStop: resetMic,
      onEnd: (audio, rate) => void saveToJournal(s, audio, rate),
    })
    micBtn.classList.add('on')
    micLabel.textContent = 'Стоп'
    statusEl.textContent = ''
  } catch (err) {
    console.error(err)
    if (session === s) session = null
    statusEl.textContent =
      err instanceof DOMException && err.name === 'NotAllowedError'
        ? 'Нет доступа к микрофону. Разреши его в настройках браузера.'
        : 'Не удалось включить микрофон (нужен HTTPS или localhost).'
  } finally {
    starting = false
  }
})

// --- сканер с камеры ---
const scannerEl = $<HTMLDivElement>('scanner')
const scanStatus = $<HTMLParagraphElement>('scanStatus')
let scanner: { stop(): void; capture(): Promise<Shot> } | null = null

// серия: камера не закрывается, каждый код сразу уходит в список
const batchBtn = $<HTMLButtonElement>('scanBatch')
const scanDone = $<HTMLButtonElement>('scanDone')
let batch = storage.get('scanBatch') === '1'
let batchAdded = 0

function syncBatch() {
  batchBtn.setAttribute('aria-pressed', String(batch))
  scanDone.hidden = !batch
  scanStatus.textContent = batch
    ? batchAdded
      ? `Серия: добавлено ${batchAdded}. Наведи на следующий код`
      : 'Серия: каждый считанный код сразу добавляется в список'
    : 'Наведи на штрихкод или просто на цифры — их в нижнюю полосу'
}
batchBtn.addEventListener('click', () => {
  batch = !batch
  storage.set('scanBatch', batch ? '1' : '0')
  syncBatch()
})
scanDone.addEventListener('click', () => closeScanner())

// замок: цифры из полосы сами не подставляются — наводишь сколько нужно и жмёшь кнопку
const lockBtn = $<HTMLButtonElement>('scanLock')
let locked = storage.get('scanLock') === '1'
const syncLock = () => lockBtn.setAttribute('aria-pressed', String(locked))
syncLock()
lockBtn.addEventListener('click', () => {
  locked = !locked
  storage.set('scanLock', locked ? '1' : '0')
  syncLock()
})

function closeScanner(fromHistory = false) {
  if (scannerEl.hidden) return
  scanner?.stop()
  scanner = null
  scannerEl.hidden = true
  // убираем запись, добавленную при открытии (если закрыли не кнопкой «назад»)
  if (!fromHistory && history.state?.scanner) history.back()
}

// «назад» на Android закрывает сканер, а не приложение
window.addEventListener('popstate', () => closeScanner(true))
$('scanClose').addEventListener('click', () => closeScanner())

// --- снимок: выбрать числа на фото ---
// Экран снимка сменяет сканер и занимает его запись в истории, чтобы «назад»
// закрывал снимок, а не приложение.
async function showPhoto(getShot: () => Promise<Shot>) {
  scanStatus.textContent = 'Снимаю…'
  try {
    const [shot, photo] = await Promise.all([getShot(), import('./photo')])
    closeScanner(true)
    history.replaceState({ photo: true }, '')
    void photo.openPhoto(shot, (codes) => {
      for (const code of codes) list.addCode(code, 'ocr')
      closePhoto()
      navigator.vibrate?.(40)
      partialEl.textContent = `Добавлено в список: ${codes.length}`
    })
  } catch (err) {
    console.error(err)
    scanStatus.textContent = 'Не получилось сделать снимок'
  }
}

async function closePhoto(fromHistory = false) {
  // без открытого снимка модуль не грузим: popstate бывает и от показа списка
  if ($('photo').hidden) return
  const photo = await import('./photo')
  if (!photo.isPhotoOpen()) return
  photo.closePhoto()
  if (!fromHistory && history.state?.photo) history.back()
}
window.addEventListener('popstate', () => void closePhoto(true))
$('photoClose').addEventListener('click', () => void closePhoto())

$('shutter').addEventListener('click', () => {
  const s = scanner
  if (s) void showPhoto(() => s.capture())
})
const photoFile = $<HTMLInputElement>('photoFile')
$('photoGallery').addEventListener('click', () => photoFile.click())
photoFile.addEventListener('change', () => {
  const file = photoFile.files?.[0]
  photoFile.value = '' // чтобы тот же файл можно было выбрать снова
  if (!file) return
  // у фото из галереи рамки нет: ищем числа по всему снимку
  void showPhoto(async () => ({
    canvas: await (await import('./scanner')).fileToPhotoCanvas(file),
    region: null,
  }))
})

$('scan').addEventListener('click', async () => {
  const openedAt = performance.now()
  input.blur()
  if (listener) {
    listener.stop()
    resetMic()
  }
  hideReview()
  statusEl.textContent = ''
  const status = scanStatus
  batchAdded = 0
  syncBatch() // состояние кнопки серии
  // кнопки цифр от прошлого раза не должны мелькать, пока включается камера
  const pick = $('scanPick')
  pick.hidden = true
  pick.replaceChildren()
  status.textContent = 'Включаю камеру…'
  scannerEl.hidden = false
  history.pushState({ scanner: true }, '')
  try {
    // сканер (ZXing + Tesseract) — отдельный чанк, грузится только сейчас
    const { startScanner, readDigitsText } = await import('./scanner')
    if (scannerEl.hidden) return // закрыли, пока грузился модуль
    const s = await startScanner(
      {
        root: scannerEl,
        video: $<HTMLVideoElement>('scanVideo'),
        frame: $('scanFrame'),
        digitsZone: $('scanDigits'),
        status,
        pick: $('scanPick'),
        torch: $<HTMLButtonElement>('scanTorch'),
        zoom: $<HTMLButtonElement>('scanZoom'),
      },
      ({ text, source, frame, read, ms, decoder, engine }) => {
        const saved = frame
          ? saveScan({ text, source, frame, read, ms, decoder, engine }, readDigitsText)
          : null
        if (batch) {
          const { number, duplicateOf } = list.addCode(text, source)
          batchAdded++
          navigator.vibrate?.(40)
          status.textContent =
            `✓ №${number}: ${text}` + (duplicateOf ? ` (такой уже есть, №${duplicateOf})` : '')
          return
        }
        closeScanner()
        // отсканированный код — целый код, поэтому заменяет поле, а не дописывается
        input.value = text
        void render()
        fieldSource = source
        onManualEdit()
        navigator.vibrate?.([30, 50, 30])
        partialEl.textContent =
          source === 'barcode' ? 'Считано со штрихкода' : 'Распознано по цифрам — проверь'
        // цифры с камеры — проверить, как диктовку: оценка пишется в журнал сканера
        if (source === 'ocr' && saved)
          void saved.then((id) => {
            if (id === null || input.value !== text) return
            showReview('камера', text, reviewScan(id), (expected) => {
              if (input.value !== text) return
              input.value = expected
              void render()
            })
          })
      },
      () => batch,
      () => locked,
      openedAt,
    )
    if (scannerEl.hidden) s.stop()
    else {
      scanner = s
      syncBatch() // заменяет подсказку сканера подсказкой с учётом серии
    }
  } catch (err) {
    console.error(err)
    closeScanner()
    statusEl.textContent =
      err instanceof DOMException && err.name === 'NotAllowedError'
        ? 'Нет доступа к камере. Разреши её в настройках браузера.'
        : 'Не удалось включить камеру.'
  }
})

// --- высота видимой области ---
// visualViewport уменьшается при открытой клавиатуре во всех браузерах (в отличие
// от vh/svh/dvh), так что кнопка микрофона остаётся над клавиатурой, если есть место.
const vv = window.visualViewport
if (vv) {
  const syncHeight = () => {
    // при pinch-zoom видимая область тоже «уменьшается» — это не клавиатура, игнорируем
    if (vv.scale > 1.01) return
    document.documentElement.style.setProperty('--vvh', `${vv.height}px`)
  }
  vv.addEventListener('resize', syncHeight)
  syncHeight()
}

// --- старт ---
createIcons({
  icons: {
    Check,
    ChevronLeft,
    ChevronRight,
    Delete,
    Flashlight,
    Hash,
    Image,
    Keyboard,
    ListPlus,
    Lock,
    LockOpen,
    Play,
    ScanBarcode,
    Trash2,
    X,
    ZoomIn,
  },
})
setFormat(format)
recordTiming('app-ready', 0)
// кнопка доступна сразу, а спиннер в ней показывает, что модель ещё грузится
loadModel()
  .then(() => micBtn.classList.remove('loading'))
  .catch((err) => {
    console.error(err)
    // если уже записывали, listen() сам выключил микрофон
    listener = null
    micBtn.classList.remove('loading', 'on')
    micBtn.disabled = true
    micLabel.textContent = 'Модель не загрузилась'
    statusEl.textContent = 'Проверь, что файл модели лежит в public/models (npm run fetch-model).'
  })
