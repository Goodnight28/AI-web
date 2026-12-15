#!/usr/bin/env bash
# Installs the latest stable Codex CLI, including its helpers. Safe to run while Codex is in use.
#   bash deploy/install-codex.sh
set -euo pipefail

DATA_DIR="${CLAUDE_WEB_DATA_DIR:-$HOME/.local/share/claude-web}"
DIR="$DATA_DIR/codex"
RELEASES="$DATA_DIR/codex-releases"

case "${CODEX_INSTALL_ARCH:-$(uname -m)}" in
  x86_64|amd64) PKG=linux-x64; TRIPLE=x86_64-unknown-linux-musl ;;
  aarch64|arm64) PKG=linux-arm64; TRIPLE=aarch64-unknown-linux-musl ;;
  *) echo "Архитектура ${CODEX_INSTALL_ARCH:-$(uname -m)} не поддерживается (нужен x86_64 или arm64)" >&2; exit 1 ;;
esac

mkdir -p "$DATA_DIR"
chmod 700 "$DATA_DIR"
# The settings installer and background updater may run at the same time.
exec 9>"$DATA_DIR/codex-install.lock"
flock -w 240 9
VERSION="$(npm view @openai/codex dist-tags.latest --fetch-retries=1 --fetch-timeout=20000)"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo 'npm не вернул стабильную версию Codex' >&2; exit 1; }

if [ -x "$DIR/bin/codex" ] && [ -f "$DIR/codex-package.json" ] && [ "$(cat "$DIR/VERSION" 2>/dev/null)" = "$VERSION" ]; then
  echo "Codex CLI $VERSION уже установлен: $DIR/bin/codex"
  exit 0
fi

mkdir -p "$RELEASES"
chmod 700 "$RELEASES"
tmp="$(mktemp -d "$DATA_DIR/.codex-install.XXXXXXXX")"
legacy=''
cleanup() {
  # Restore the original installation if migration failed before publishing the symlink.
  if [ -n "$legacy" ] && [ ! -e "$DIR" ] && [ ! -L "$DIR" ]; then mv "$legacy" "$DIR"; fi
  rm -rf "$tmp"
}
trap cleanup EXIT
(cd "$tmp" && npm pack --silent --fetch-retries=1 --fetch-timeout=20000 "@openai/codex@$VERSION-$PKG" >/dev/null && tar -xzf ./*.tgz)
SRC="$tmp/package/vendor/$TRIPLE"
[ -x "$SRC/bin/codex" ] && [ -f "$SRC/codex-package.json" ] || { echo 'Неполный пакет Codex' >&2; exit 1; }
mkdir "$tmp/home"
[ "$(CODEX_HOME="$tmp/home" "$SRC/bin/codex" --version)" = "codex-cli $VERSION" ] || { echo 'Неверная версия Codex в пакете' >&2; exit 1; }
echo "$VERSION" > "$SRC/VERSION"
# Immutable releases keep running processes and their helpers together during updates.
release="$RELEASES/$VERSION-$PKG"
if [ -e "$release" ]; then
  # An earlier installation of this release is complete; never overwrite running executables.
  [ -x "$release/bin/codex" ] && [ -f "$release/codex-package.json" ] || { echo 'Повреждённая установка Codex' >&2; exit 1; }
else
  mv "$SRC" "$release"
  chmod 700 "$release"
fi
ln -s "$release" "$tmp/current"
if [ -d "$DIR" ] && [ ! -L "$DIR" ]; then
  legacy="$RELEASES/legacy-$(date +%s%N)"
  mv "$DIR" "$legacy"
fi
mv -Tf "$tmp/current" "$DIR"

# Keep any release still used by a CLI or helper process. Reclaim unused old versions.
active=''
for exe in /proc/[0-9]*/exe; do
  target="$(readlink "$exe" 2>/dev/null || true)"
  case "$target" in "$RELEASES/"*) active+="$target"$'\n' ;; esac
done
for old in "$RELEASES/"*; do
  [ -d "$old" ] || continue
  [ "$old" = "$release" ] && continue
  case "$active" in *"$old/"*) continue ;; esac
  rm -rf -- "$old"
done
echo "Codex CLI $VERSION установлен: $DIR/bin/codex"
