#!/usr/bin/env bash
# Модель распознавания строки PP-OCRv5 (английская, mobile; Apache 2.0) в ONNX:
# public/ocr/paddle-rec.onnx и словарь public/ocr/paddle-dict.txt.
# Скачиваем один раз в .model-cache/ из закреплённой ревизии и проверяем sha256.
set -euo pipefail
cd "$(dirname "$0")/.."

REV=7b02d0a30a07ba2b92ad1ff5a8941ae2c633de65
BASE=https://huggingface.co/monkt/paddleocr-onnx/resolve/$REV/languages/english
CACHE=.model-cache/paddle-$REV
OUT=public/ocr

fetch() { # имя-в-репозитории имя-в-public sha256
  local src=$CACHE/$1
  if [ ! -f "$src" ] || ! echo "$3  $src" | sha256sum -c --status; then
    mkdir -p "$CACHE"
    echo "Скачиваю $1 (PP-OCRv5)…"
    curl -fL --progress-bar -o "$src.part" "$BASE/$1"
    echo "$3  $src.part" | sha256sum -c --status || { echo "sha256 не совпал: $1" >&2; exit 1; }
    mv "$src.part" "$src"
  fi
  mkdir -p "$OUT"
  cmp -s "$src" "$OUT/$2" || cp "$src" "$OUT/$2"
}

fetch rec.onnx paddle-rec.onnx 4e16deb22c4da6468bdca539b2cd3c8687825538b67109177c47d359ab994cd7
fetch dict.txt paddle-dict.txt e025a66d31f327ba0c232e03f407ae8d105e1e709e7ccb3f408aa778c24e70d6
echo "Модель OCR готова: $OUT/paddle-rec.onnx"
