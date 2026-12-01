#!/usr/bin/env bash
# Rootless graphical browser runtime. noVNC itself is bundled by Vite from its pinned npm package.
set -euo pipefail
ulimit -c 0
LOGIN_DIR="${CLAUDE_WEB_DATA_DIR:-$HOME/.local/share/claude-web}/login-browser"
mkdir -p "$LOGIN_DIR"
chmod 700 "$LOGIN_DIR"
LOGIN_TMP="$(mktemp -d)"
trap 'rm -rf "$LOGIN_TMP"' EXIT
mkdir -p "$LOGIN_DIR/runtime"
# Extract missing distro packages privately, never apt install or change system configuration.
(
  cd "$LOGIN_TMP"
  apt-get download x11vnc libvncserver1 libvncclient1 libxtst6 libxinerama1 xvfb xauth libxfont2 xclip libxmu6 libsm6 libice6 >/dev/null
  apt-get download libxt6t64 >/dev/null 2>&1 || apt-get download libxt6 >/dev/null
)
for pkg in "$LOGIN_TMP"/*.deb; do dpkg -x "$pkg" "$LOGIN_DIR/runtime"; done
LOGIN_CHROME="${LOGIN_BROWSER_CHROME:-}"
if [ ! -x "$LOGIN_DIR/chrome/chrome" ]; then
  LOGIN_STAGE="$(mktemp -d "$LOGIN_DIR/.chrome.XXXXXXXX")"
  trap 'rm -rf "$LOGIN_TMP" "$LOGIN_STAGE"' EXIT
  if [ -z "$LOGIN_CHROME" ]; then
    LOGIN_CHROME="$(find "$HOME/.cache/ms-playwright" -path '*/chrome-linux64/chrome' -type f 2>/dev/null | sort -V | tail -1 || true)"
  fi
  if [ -n "$LOGIN_CHROME" ] && [ -x "$LOGIN_CHROME" ]; then
    cp -a "$(dirname "$LOGIN_CHROME")/." "$LOGIN_STAGE/"
  else
    LOGIN_TMP="$LOGIN_TMP" LOGIN_STAGE="$LOGIN_STAGE" python3 - <<'PY'
import json, os, urllib.request, zipfile
meta=json.load(urllib.request.urlopen('https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json'))
url=next(x['url'] for x in meta['channels']['Stable']['downloads']['chrome'] if x['platform']=='linux64')
archive=os.path.join(os.environ['LOGIN_TMP'],'chrome.zip')
urllib.request.urlretrieve(url,archive)
with zipfile.ZipFile(archive) as z: z.extractall(os.environ['LOGIN_TMP'])
import shutil
shutil.copytree(os.path.join(os.environ['LOGIN_TMP'],'chrome-linux64'),os.environ['LOGIN_STAGE'],dirs_exist_ok=True)
PY
    chmod +x "$LOGIN_STAGE/chrome" "$LOGIN_STAGE/chrome_crashpad_handler" "$LOGIN_STAGE/chrome_sandbox"
  fi
  # An interrupted older installer may have left an incomplete directory.
  if [ -e "$LOGIN_DIR/chrome" ]; then mv "$LOGIN_DIR/chrome" "$LOGIN_STAGE.incomplete"; fi
  mv "$LOGIN_STAGE" "$LOGIN_DIR/chrome"
  rm -rf "$LOGIN_STAGE.incomplete"
fi
LOGIN_DIR="$LOGIN_DIR" python3 - <<'PY'
import os,json,glob
root=os.environ['LOGIN_DIR']; lib=glob.glob(root+'/runtime/usr/lib/*-linux-gnu')[0]
config={'chrome':root+'/chrome/chrome','xvfb':root+'/runtime/usr/bin/Xvfb','x11vnc':root+'/runtime/usr/bin/x11vnc','xauth':root+'/runtime/usr/bin/xauth','xclip':root+'/runtime/usr/bin/xclip','libraryPath':lib}
with open(root+'/runtime.json','w') as f:json.dump(config,f)
os.chmod(root+'/runtime.json',0o600)
PY
# Fail closed rather than silently disable Chromium's sandbox.
if XDG_CONFIG_HOME="$LOGIN_TMP/config" XDG_CACHE_HOME="$LOGIN_TMP/cache" timeout 20s "$LOGIN_DIR/chrome/chrome" --headless --disable-gpu --user-data-dir="$LOGIN_TMP/probe-profile" --dump-dom about:blank >"$LOGIN_TMP/probe" 2>&1; then
  rm -f "$LOGIN_DIR/sandbox-required"
  echo 'Браузер для входа установлен.'
else
  touch "$LOGIN_DIR/sandbox-required"
  echo 'Браузер установлен. Для Chromium нужно разово разрешить системную изоляцию:'
  echo "sudo bash deploy/enable-login-browser-sandbox.sh $(id -un)"
fi
