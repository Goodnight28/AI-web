#!/usr/bin/env bash
# Перегенерирует src/codex/gen из установленного Codex CLI (npm run codex:types).
# Генератор пишет импорты без расширений, а tsconfig (nodenext) их не принимает — дописываем .ts.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
BIN="${CODEX_BIN:-${CLAUDE_WEB_DATA_DIR:-$HOME/.local/share/claude-web}/codex/bin/codex}"
OUT=src/codex/gen
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
rm -rf "$OUT"
# CLI пишет служебные файлы в HOME и CODEX_HOME — отдельная папка, ~/.codex не трогаем
HOME="$tmp" CODEX_HOME="$tmp" "$BIN" app-server generate-ts --out "$OUT"
find "$OUT" -name '*.ts' -exec sed -i -E 's#(from "\.{1,2}/[^"]*)"#\1.ts"#; s#(from "\./v2)\.ts"#\1/index.ts"#' {} +
