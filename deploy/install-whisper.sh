#!/usr/bin/env bash
# Голосовой ввод: ставит faster-whisper и модель small в <data dir>/whisper. Root не нужен, можно перезапускать.
#
#   bash deploy/install-whisper.sh
#
# Сервер сам запускает распознавание, когда нажали на микрофон, и выгружает модель после простоя,
# так что в покое она не занимает память. Пока эта папка не создана, микрофона в вебе нет.
set -euo pipefail

DATA_DIR="${CLAUDE_WEB_DATA_DIR:-$HOME/.local/share/claude-web}"
DIR="$DATA_DIR/whisper"
mkdir -p "$DIR/models"
chmod 700 "$DATA_DIR" "$DIR"

PY="$DIR/venv/bin/python"
if [ ! -x "$PY" ]; then
  # в системе нет ensurepip и pip: окружение без pip, pip ставим скриптом с pypa.io
  python3 -I -m venv --without-pip "$DIR/venv"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL https://bootstrap.pypa.io/get-pip.py -o "$tmp/get-pip.py"
  "$PY" -I "$tmp/get-pip.py" --quiet --disable-pip-version-check
fi

"$PY" -I -m pip install --quiet --disable-pip-version-check --upgrade faster-whisper
# имя модели то же, что MODEL в server/src/voice.ts
"$PY" -I - "$DIR/models" small <<'PY'
import sys
from faster_whisper import download_model

print(download_model(sys.argv[2], cache_dir=sys.argv[1]))
PY
touch "$DIR/ready"
echo "Готово: $DIR"
