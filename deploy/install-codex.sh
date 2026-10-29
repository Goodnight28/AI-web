#!/usr/bin/env bash
# Движок Codex: ставит закреплённую версию Codex CLI в <data dir>/codex/bin/codex. Root не нужен, можно перезапускать.
#
#   bash deploy/install-codex.sh
#
# Версия — в server/src/codex/version.ts (под неё сгенерированы типы протокола). Та же версия уже стоит — ничего не качает.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATA_DIR="${CLAUDE_WEB_DATA_DIR:-$HOME/.local/share/claude-web}"
DIR="$DATA_DIR/codex"

VERSION="$(sed -n "s/^export const CODEX_VERSION = '\([^']*\)';.*/\1/p" "$HERE/../server/src/codex/version.ts")"
[ -n "$VERSION" ] || { echo "Не удалось прочитать версию из server/src/codex/version.ts" >&2; exit 1; }

case "${CODEX_INSTALL_ARCH:-$(uname -m)}" in
  x86_64|amd64) PKG=linux-x64; TRIPLE=x86_64-unknown-linux-musl ;;
  aarch64|arm64) PKG=linux-arm64; TRIPLE=aarch64-unknown-linux-musl ;;
  *) echo "Архитектура ${CODEX_INSTALL_ARCH:-$(uname -m)} не поддерживается (нужен x86_64 или arm64)" >&2; exit 1 ;;
esac

# codex-package.json — признак полной установки: рядом с codex лежат его помощники (codex-code-mode-host и др.), без них CLI не выполняет команды
if [ -x "$DIR/bin/codex" ] && [ -f "$DIR/codex-package.json" ] && [ "$(cat "$DIR/VERSION" 2>/dev/null)" = "$VERSION" ]; then
  echo "Codex CLI $VERSION уже установлен: $DIR/bin/codex"
  exit 0
fi

mkdir -p "$DATA_DIR"
chmod 700 "$DATA_DIR"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp" "$DIR.new" "$DIR.old"' EXIT
# сам @openai/codex — только обёртка без бинаря; бинарь лежит в пакете платформы
(cd "$tmp" && npm pack --silent "@openai/codex@$VERSION-$PKG" >/dev/null && tar -xzf ./*.tgz)
SRC="$tmp/package/vendor/$TRIPLE"
[ -f "$SRC/bin/codex" ] || { echo "В пакете нет бинаря vendor/$TRIPLE/bin/codex" >&2; exit 1; }

# ставим всё дерево пакета (bin/*, codex-resources, codex-package.json): CLI ищет помощников рядом с собой
rm -rf "$DIR.new" "$DIR.old"
mkdir -p "$DIR.new"
cp -a "$SRC/." "$DIR.new/"
chmod 700 "$DIR.new"
echo "$VERSION" > "$DIR.new/VERSION"
[ -d "$DIR" ] && mv "$DIR" "$DIR.old"
mv "$DIR.new" "$DIR"
rm -rf "$DIR.old"
echo "Codex CLI $VERSION установлен: $DIR/bin/codex"
