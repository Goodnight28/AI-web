#!/usr/bin/env bash
# Fake system root and commands: never touch real systemd or process limits.
set -euo pipefail
TEST_REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TEST_TMP="$(mktemp -d)"
trap 'rm -rf "$TEST_TMP"' EXIT
mkdir -p "$TEST_TMP/bin" "$TEST_TMP/root/etc/security/limits.d"
export TEST_LOG="$TEST_TMP/log"
export TEST_USER_HOME="$TEST_TMP/user-home"
mkdir -p "$TEST_USER_HOME/.local/bin"
cat > "$TEST_USER_HOME/.local/bin/claude-web" <<'STUB'
#!/usr/bin/env bash
set -eu
[ "$1" = restart ] && [ "$XDG_RUNTIME_DIR" = /run/user/1000 ]
echo 'graceful-requested' >> "$TEST_LOG"
STUB
chmod +x "$TEST_USER_HOME/.local/bin/claude-web"
cat > "$TEST_TMP/bin/id" <<'STUB'
#!/usr/bin/env bash
if [ "$#" -eq 1 ]; then echo "${TEST_EUID:-0}"; else echo 1000; fi
STUB
cat > "$TEST_TMP/bin/getent" <<'STUB'
#!/usr/bin/env bash
echo "dev:x:1000:1000::$TEST_USER_HOME:/bin/bash"
STUB
cat > "$TEST_TMP/bin/systemctl" <<'STUB'
#!/usr/bin/env bash
echo "systemctl $*" >> "$TEST_LOG"
if [ "$1" = show ]; then echo "${TEST_MANAGER_PID:-1234}"; fi
STUB
cat > "$TEST_TMP/bin/prlimit" <<'STUB'
#!/usr/bin/env bash
echo "prlimit $*" >> "$TEST_LOG"
exit "${TEST_PRLIMIT_FAIL:-0}"
STUB
cat > "$TEST_TMP/bin/runuser" <<'STUB'
#!/usr/bin/env bash
echo "runuser $*" >> "$TEST_LOG"
shift 3
case "$1" in sh|env) "$@" ;; esac
STUB
chmod +x "$TEST_TMP/bin/"*
export PATH="$TEST_TMP/bin:$PATH"
# Substitute only filesystem destinations; the production script has no test-mode switches.
sed -e "s|/etc/systemd/system|$TEST_TMP/root/etc/systemd/system|g" -e "s|/etc/security/limits.d|$TEST_TMP/root/etc/security/limits.d|g" "$TEST_REPO/deploy/enable-whisper-priority.sh" > "$TEST_TMP/install.sh"

bash "$TEST_TMP/install.sh" dev > "$TEST_TMP/output"
grep -qx 'LimitNICE=40' "$TEST_TMP/root/etc/systemd/system/user@1000.service.d/claude-web-whisper-priority.conf"
grep -qx 'dev - nice -20' "$TEST_TMP/root/etc/security/limits.d/claude-web-whisper-priority.conf"
grep -qx 'prlimit --pid 1234 --nice=40:40' "$TEST_LOG"
grep -qx 'systemctl daemon-reload' "$TEST_LOG"
grep -qx "runuser -u dev -- env XDG_RUNTIME_DIR=/run/user/1000 $TEST_USER_HOME/.local/bin/claude-web restart" "$TEST_LOG"
grep -qx 'graceful-requested' "$TEST_LOG"
grep -qx 'LimitNICE=40' "$TEST_USER_HOME/.config/systemd/user/claude-web.service.d/whisper-priority.conf"
! grep -Eq 'systemctl .*restart|caddy' "$TEST_LOG"
# Repeating the installer is harmless.
bash "$TEST_TMP/install.sh" dev > /dev/null
! TEST_EUID=1000 bash "$TEST_TMP/install.sh" dev > /dev/null 2>&1
! bash "$TEST_TMP/install.sh" root > /dev/null 2>&1
! bash "$TEST_TMP/install.sh" 'bad/user' > /dev/null 2>&1
: > "$TEST_LOG"
! TEST_PRLIMIT_FAIL=1 bash "$TEST_TMP/install.sh" dev > /dev/null 2>&1
! grep -q 'claude-web restart' "$TEST_LOG"
: > "$TEST_LOG"
TEST_MANAGER_PID=0 bash "$TEST_TMP/install.sh" dev > /dev/null
! grep -Eq '^prlimit |claude-web restart' "$TEST_LOG"
echo 'PASS whisper priority install, repeatability, permission checks and graceful restart'
