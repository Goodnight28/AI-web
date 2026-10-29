#!/usr/bin/env bash
# Tests for deploy/install-codex.sh: stub npm (no network), temp data dir.
#   bash deploy/tests/codex-install.test.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/../install-codex.sh"
VERSION="$(sed -n "s/^export const CODEX_VERSION = '\([^']*\)';.*/\1/p" "$HERE/../../server/src/codex/version.ts")"
ORIG_PATH="$PATH"
fails=0

setup() {
  T="$(mktemp -d)"
  mkdir -p "$T/stubs"
  export CLAUDE_WEB_DATA_DIR="$T/data" PATH="$T/stubs:$ORIG_PATH"
  unset CODEX_INSTALL_ARCH
  : > "$T/npm.log"
  # npm pack <spec>: кладёт в cwd tgz с бинарём для обеих платформ, как настоящий пакет
  cat > "$T/stubs/npm" <<STUB
#!/usr/bin/env bash
echo "\$*" >> "$T/npm.log"
[ "\$1" = pack ] || exit 1
spec="\${@: -1}"
w="\$(mktemp -d)"
for tr in x86_64-unknown-linux-musl aarch64-unknown-linux-musl; do
  mkdir -p "\$w/package/vendor/\$tr/bin"
  printf '#!/bin/sh\necho "codex-cli fake %s"\n' "\$spec" > "\$w/package/vendor/\$tr/bin/codex"
  printf '#!/bin/sh\necho helper\n' > "\$w/package/vendor/\$tr/bin/codex-code-mode-host"
  mkdir -p "\$w/package/vendor/\$tr/codex-resources/voice/bin"
  printf '#!/bin/sh\n' > "\$w/package/vendor/\$tr/codex-resources/voice/bin/codex-voice-host"
  echo '{}' > "\$w/package/vendor/\$tr/codex-package.json"
  chmod +x "\$w/package/vendor/\$tr/bin/"* "\$w/package/vendor/\$tr/codex-resources/voice/bin/"*
done
tar -czf ./fake.tgz -C "\$w" package
rm -rf "\$w"
STUB
  chmod +x "$T/stubs/npm"
}

fail() { echo "FAIL $CUR: $*"; fails=$((fails + 1)); }
assert_eq() { [[ "$1" == "$2" ]] || fail "$3: expected '$2', got '$1'"; }

test_installs_binary() {
  CODEX_INSTALL_ARCH=x86_64 bash "$SCRIPT" > "$T/out" 2> "$T/err" || fail "exit $?, stderr: $(cat "$T/err")"
  local bin="$T/data/codex/bin/codex"
  [[ -x "$bin" ]] || fail "binary missing or not executable"
  assert_eq "$(grep -c "pack.*@openai/codex@$VERSION-linux-x64\$" "$T/npm.log")" 1 "npm pack call"
  assert_eq "$(cat "$T/data/codex/VERSION")" "$VERSION" "VERSION file"
  grep -q "$VERSION-linux-x64" "$bin" || fail "binary is not from the x64 package"
}

test_installs_helpers_next_to_binary() {
  CODEX_INSTALL_ARCH=x86_64 bash "$SCRIPT" > /dev/null 2> "$T/err" || fail "exit $?, stderr: $(cat "$T/err")"
  [[ -x "$T/data/codex/bin/codex-code-mode-host" ]] || fail "codex-code-mode-host missing or not executable"
  [[ -x "$T/data/codex/codex-resources/voice/bin/codex-voice-host" ]] || fail "codex-resources not installed"
  [[ -f "$T/data/codex/codex-package.json" ]] || fail "codex-package.json missing"
}

test_old_layout_is_reinstalled() {
  CODEX_INSTALL_ARCH=x86_64 bash "$SCRIPT" > /dev/null 2>&1
  rm -rf "$T/data/codex/bin/codex-code-mode-host" "$T/data/codex/codex-package.json" "$T/data/codex/codex-resources"
  : > "$T/npm.log"
  CODEX_INSTALL_ARCH=x86_64 bash "$SCRIPT" > /dev/null 2>&1
  assert_eq "$(wc -l < "$T/npm.log" | tr -d ' ')" 1 "npm calls for an install without helpers"
  [[ -x "$T/data/codex/bin/codex-code-mode-host" ]] || fail "helper not restored"
}

test_arm64_uses_arm_package() {
  CODEX_INSTALL_ARCH=aarch64 bash "$SCRIPT" > /dev/null 2> "$T/err" || fail "exit $?"
  grep -q "@openai/codex@$VERSION-linux-arm64" "$T/npm.log" || fail "arm64 package not requested"
}

test_second_run_downloads_nothing() {
  CODEX_INSTALL_ARCH=x86_64 bash "$SCRIPT" > /dev/null 2>&1
  : > "$T/npm.log"
  CODEX_INSTALL_ARCH=x86_64 bash "$SCRIPT" > /dev/null 2> "$T/err" || fail "exit $?"
  assert_eq "$(wc -l < "$T/npm.log" | tr -d ' ')" 0 "npm calls on rerun"
}

test_other_version_reinstalls() {
  CODEX_INSTALL_ARCH=x86_64 bash "$SCRIPT" > /dev/null 2>&1
  echo 0.0.1 > "$T/data/codex/VERSION"
  : > "$T/npm.log"
  CODEX_INSTALL_ARCH=x86_64 bash "$SCRIPT" > /dev/null 2>&1
  assert_eq "$(wc -l < "$T/npm.log" | tr -d ' ')" 1 "npm calls after version change"
  assert_eq "$(cat "$T/data/codex/VERSION")" "$VERSION" "VERSION file"
}

test_unsupported_arch_fails() {
  CODEX_INSTALL_ARCH=riscv64 bash "$SCRIPT" > /dev/null 2> "$T/err" && fail "expected failure"
  grep -q 'не поддерживается' "$T/err" || fail "no message: $(cat "$T/err")"
  assert_eq "$(wc -l < "$T/npm.log" | tr -d ' ')" 0 "npm calls"
  [[ -e "$T/data/codex/bin/codex" ]] && fail "binary installed"
}

test_failed_download_leaves_nothing() {
  printf '#!/usr/bin/env bash\nexit 1\n' > "$T/stubs/npm"
  CODEX_INSTALL_ARCH=x86_64 bash "$SCRIPT" > /dev/null 2>&1 && fail "expected failure"
  [[ -e "$T/data/codex/bin/codex" || -e "$T/data/codex/VERSION" ]] && fail "partial install left"
  return 0
}

for t in $(declare -F | awk '{print $3}' | grep '^test_'); do
  CUR=$t
  setup
  before=$fails
  $t
  [[ $fails == "$before" ]] && echo "ok $t"
  rm -rf "$T"
done
[[ $fails == 0 ]] && echo "all passed" || echo "$fails failure(s)"
exit $((fails > 0))
