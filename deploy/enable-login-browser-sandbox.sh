#!/usr/bin/env bash
# Run by the owner with sudo, once. Enables user namespaces for this executable only.
set -euo pipefail
ulimit -c 0
[ "$(id -u)" -eq 0 ] || { echo 'Запустите через sudo.' >&2; exit 1; }
LOGIN_USER="${1:-${SUDO_USER:-}}"
[[ "$LOGIN_USER" =~ ^[a-z_][a-z0-9_-]*$ ]] || { echo 'Укажите имя пользователя.' >&2; exit 1; }
LOGIN_HOME="$(getent passwd "$LOGIN_USER" | cut -d: -f6)"
[ -n "$LOGIN_HOME" ] && [ "$LOGIN_HOME" != /root ] || exit 1
LOGIN_ROOT="${2:-$LOGIN_HOME/.local/share/claude-web/login-browser}"
LOGIN_BIN="$LOGIN_ROOT/chrome/chrome"
[ -x "$LOGIN_BIN" ] || { echo 'Сначала выполните install-login-browser.sh от обычного пользователя.' >&2; exit 1; }
# Reject paths that could change the AppArmor profile syntax.
[[ "$LOGIN_BIN" =~ ^/[a-zA-Z0-9_./-]+$ ]] || exit 1
command -v apparmor_parser >/dev/null || { echo 'Нужен AppArmor; автоматическое отключение изоляции не поддерживается.' >&2; exit 1; }
cat > /etc/apparmor.d/claude-web-login-browser <<PROFILE
abi <abi/4.0>,
include <tunables/global>
profile claude-web-login-browser "$LOGIN_BIN" flags=(unconfined) {
  userns,
}
PROFILE
apparmor_parser -r /etc/apparmor.d/claude-web-login-browser
# Verify with a disposable profile, never the user's normal browser profile.
LOGIN_PROBE="$(runuser -u "$LOGIN_USER" -- mktemp -d)"
trap 'rm -rf "$LOGIN_PROBE"' EXIT
timeout 20s runuser -u "$LOGIN_USER" -- env XDG_CONFIG_HOME="$LOGIN_PROBE/config" XDG_CACHE_HOME="$LOGIN_PROBE/cache" "$LOGIN_BIN" --headless --disable-gpu --user-data-dir="$LOGIN_PROBE" --dump-dom about:blank >/dev/null 2>&1
rm -f "$LOGIN_ROOT/sandbox-required"
echo 'Системная изоляция Chromium разрешена. Перезапуск сервера не нужен.'
