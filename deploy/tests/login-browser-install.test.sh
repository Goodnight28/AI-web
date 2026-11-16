#!/usr/bin/env bash
# Tests only a private fake runtime; no packages, root writes or production changes.
set -euo pipefail
TEST_REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TEST_TMP="$(mktemp -d)"
trap 'rm -rf "$TEST_TMP"' EXIT
mkdir -p "$TEST_TMP/bin" "$TEST_TMP/source-chrome"
cat > "$TEST_TMP/bin/apt-get" <<'STUB'
#!/usr/bin/env bash
[ "$1" = download ] || exit 99
shift
for name in "$@"; do touch "$name.deb"; done
STUB
cat > "$TEST_TMP/bin/dpkg" <<'STUB'
#!/usr/bin/env bash
[ "$1" = -x ] || exit 99
mkdir -p "$3/usr/bin" "$3/usr/lib/x86_64-linux-gnu"
case "$2" in
  */xvfb.deb) name=Xvfb ;;
  */x11vnc.deb) name=x11vnc ;;
  */xauth.deb) name=xauth ;;
  */xclip.deb) name=xclip ;;
  *) exit 0 ;;
esac
printf '#!/bin/sh\nexit 0\n' > "$3/usr/bin/$name"
chmod +x "$3/usr/bin/$name"
STUB
cat > "$TEST_TMP/bin/timeout" <<'STUB'
#!/usr/bin/env bash
[ "$1" = 20s ] || exit 99
shift
exec "$@"
STUB
cat > "$TEST_TMP/source-chrome/chrome" <<'STUB'
#!/usr/bin/env bash
exit "${TEST_SANDBOX_FAIL:-0}"
STUB
chmod +x "$TEST_TMP/bin/"* "$TEST_TMP/source-chrome/chrome"
export PATH="$TEST_TMP/bin:$PATH"
export CLAUDE_WEB_DATA_DIR="$TEST_TMP/data"
export LOGIN_BROWSER_CHROME="$TEST_TMP/source-chrome/chrome"
bash "$TEST_REPO/deploy/install-login-browser.sh" >/dev/null
[ -x "$TEST_TMP/data/login-browser/chrome/chrome" ]
[ ! -e "$TEST_TMP/data/login-browser/sandbox-required" ]
python3 - "$TEST_TMP/data/login-browser/runtime.json" <<'PY'
import json,sys,os
cfg=json.load(open(sys.argv[1]))
assert all(os.path.exists(cfg[k]) for k in ['chrome','xvfb','x11vnc','xauth','xclip'])
assert os.stat(os.path.dirname(sys.argv[1])).st_mode & 0o777 == 0o700
assert os.stat(sys.argv[1]).st_mode & 0o777 == 0o600
PY
TEST_SANDBOX_FAIL=1 bash "$TEST_REPO/deploy/install-login-browser.sh" > "$TEST_TMP/message"
[ -e "$TEST_TMP/data/login-browser/sandbox-required" ]
rg -q enable-login-browser-sandbox "$TEST_TMP/message"
bash "$TEST_REPO/deploy/install-login-browser.sh" >/dev/null
[ ! -e "$TEST_TMP/data/login-browser/sandbox-required" ]
echo 'PASS login-browser rootless install, private permissions, repeatability and fail-closed sandbox probe'
