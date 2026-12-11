import { copyFileSync, mkdirSync, readdirSync } from 'node:fs'
import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'
import basicSsl from '@vitejs/plugin-basic-ssl'

// HTTPS=1 npm run dev -> самоподписанный HTTPS, чтобы микрофон работал с телефона в локальной сети
const https = process.env.HTTPS === '1'

// Модель собирает scripts/fetch-model.sh (запускается перед dev и build), в имени
// файла — хэш содержимого, чтобы браузер не взял старую модель из кэша IndexedDB
function modelFile(): string {
  const files = (() => {
    try {
      return readdirSync('public/models').filter((f) => /^vosk-model-\w+\.tar\.gz$/.test(f))
    } catch {
      return []
    }
  })()
  if (files.length !== 1) {
    throw new Error(
      `Ожидается ровно одна модель public/models/vosk-model-*.tar.gz, найдено ${files.length}. ` +
        'Запусти npm run fetch-model.',
    )
  }
  return files[0]
}

// Языковые данные Tesseract (распознавание цифр в сканере) раздаём сами, а не с CDN,
// чтобы сканер работал офлайн. Tesseract ищет файл по имени <langPath>/eng.traineddata.gz,
// поэтому кладём его в public/ocr (в git не хранится), а не импортом с хэшем в имени.
mkdirSync('public/ocr', { recursive: true })
copyFileSync(
  'node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz',
  'public/ocr/eng.traineddata.gz',
)

export default defineConfig({
  // GitHub Pages project page: https://hexlabelposition.github.io/vocade/
  base: '/vocade/',
  define: { __MODEL_FILE__: JSON.stringify(modelFile()) },
  // воркер PP-OCR — ES-модуль: onnxruntime внутри грузит части через import()
  worker: { format: 'es' },
  plugins: [
    ...(https ? [basicSsl()] : []),
    VitePWA({
      // не autoUpdate: тот перезагружает открытую страницу после каждого деплоя, а это
      // заново инициализирует модель. Новая версия включится при следующем запуске приложения
      registerType: 'prompt',
      includeAssets: ['icon.svg', 'icon-192.png', 'icon-512.png'],
      manifest: {
        name: 'Vocade',
        short_name: 'Vocade',
        description: 'Продиктуй цифры, получи Code128 или QR. Работает офлайн.',
        lang: 'ru',
        start_url: '.',
        scope: '.',
        display: 'standalone',
        background_color: '#ffffff',
        theme_color: '#111827',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // модель речи и сканер (wasm, данные и модели OCR) кладём в precache: после первого открытия всё работает без сети
        // + модель PP-OCR (onnx) и её словарь
        globPatterns: ['**/*.{js,css,html,svg,png,gz,wasm,onnx}', 'ocr/*.txt'],
        maximumFileSizeToCacheInBytes: 100 * 1024 * 1024,
      },
    }),
  ],
  server: { host: https },
})
