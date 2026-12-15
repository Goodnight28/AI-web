#!/usr/bin/env bash
# Tests for deploy/claude-web-access: fake root (CW_ACCESS_TEST_ROOT) and stub commands on PATH.
#   bash deploy/tests/access.test.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HELPER="$HERE/../claude-web-access"
STUBS="$HERE/stubs"
NOW=1800000000
fails=0

setup() {
  T="$(mktemp -d)"
  export T CW_ACCESS_TEST_ROOT="$T/root" CW_ACCESS_NOW=$NOW PATH="$STUBS:$ORIG_PATH"
  R="$CW_ACCESS_TEST_ROOT"
  mkdir -p "$R/etc/claude-web/sites" "$R/etc/caddy/sites.d" "$R/run" "$T/units"
  printf 'NAME=ExampleSite\nPORT=8443\nUPSTREAM=127.0.0.1:5173\n' > "$R/etc/claude-web/sites/examplesite.conf"
  printf 'PUBLIC_IP=203.0.113.10\nTAILSCALE_HOST=my-vps.tailnet-example.ts.net\n' > "$R/etc/claude-web/hosts"
  printf '# IP list\n198.51.100.10\n198.51.100.20\n' > "$R/etc/claude-web/allowed-ips"
  : > "$T/ufw.rules"
  : > "$T/calls.log"
}
ORIG_PATH="$PATH"

run() { "$HELPER" "$@" > "$T/out" 2> "$T/err"; }
flag() { echo "$R/run/claude-web/access/$1.on"; }
rules_with() { grep -c "|$1\$" "$T/ufw.rules"; }
has_rule() { grep -qxF "$1" "$T/ufw.rules"; }
fail() { echo "FAIL $CUR: $*"; fails=$((fails + 1)); }
ok_exit() { [[ $1 == 0 ]] || fail "exit $1, stderr: $(cat "$T/err")"; }
bad_exit() { [[ $1 != 0 ]] || fail "expected failure ($2)"; }
assert_eq() { [[ "$1" == "$2" ]] || fail "$3: expected '$2', got '$1'"; }

# ---------- on / off ----------

test_mobile_only_allows_the_fixed_operation() {
  mkdir -p "$R/usr/local/sbin"
  cat > "$R/usr/local/sbin/claude-web-mobile" <<'STUB'
#!/bin/bash
[[ $PWD == / && $# == 1 && $1 == on && -z ${CW_ACCESS_TEST_ROOT:-} && $HOME == /root ]] || exit 55
echo mobile-ready
STUB
  chmod +x "$R/usr/local/sbin/claude-web-mobile"
  run on @mobile; ok_exit $?
  assert_eq "$(cat "$T/out")" mobile-ready "mobile helper"
  run off @mobile; bad_exit $? "disable mobile"
  run on @mobile migrate; bad_exit $? "additional argument"
  run on '@mobile on'; bad_exit $? "invalid mobile id"
  run on @mobile:22; bad_exit $? "custom port"
  [[ ! -s $T/calls.log ]] || fail "regular site rules changed"
}

test_on_adds_rules_and_flag() {
  run on examplesite; ok_exit $?
  has_rule '8443/tcp|-|198.51.100.10|cw-access:examplesite' || fail "no rule for 198.51.100.10"
  has_rule '8443/tcp|-|198.51.100.20|cw-access:examplesite' || fail "no rule for 198.51.100.20"
  has_rule '8443/tcp|tailscale0|Anywhere|cw-access:examplesite' || fail "no tailscale0 rule"
  assert_eq "$(grep '^since=' "$(flag examplesite)")" "since=$NOW" "flag since"
  assert_eq "$(grep '^until=' "$(flag examplesite)")" "until=$((NOW + 10800))" "flag until"
}

test_on_again_restarts_timer() {
  run on examplesite
  CW_ACCESS_NOW=$((NOW + 100)) run on examplesite; ok_exit $?
  assert_eq "$(grep '^until=' "$(flag examplesite)")" "until=$((NOW + 100 + 10800))" "flag until"
  assert_eq "$(rules_with cw-access:examplesite)" 4 "rule count (2 IPs + tailscale0 v4/v6)"
}

test_on_without_tailscale_host() {
  printf 'PUBLIC_IP=203.0.113.10\n' > "$R/etc/claude-web/hosts"
  run on examplesite; ok_exit $?
  assert_eq "$(rules_with cw-access:examplesite)" 2 "rule count"
  grep -q tailscale0 "$T/ufw.rules" && fail "unexpected tailscale0 rule"
}

test_off_removes_all_rules() {
  run on examplesite
  echo '8443/tcp|-|1.2.3.4|cw-access:examplesite' >> "$T/ufw.rules"
  echo '22/tcp|-|Anywhere|SSH' >> "$T/ufw.rules"
  echo '443/tcp|-|198.51.100.10|claude-web' >> "$T/ufw.rules"
  echo '9000/tcp|-|198.51.100.10|cw-access:examplesite-old' >> "$T/ufw.rules"
  run off examplesite; ok_exit $?
  assert_eq "$(rules_with cw-access:examplesite)" 0 "examplesite rules left"
  has_rule '22/tcp|-|Anywhere|SSH' || fail "SSH rule removed"
  has_rule '443/tcp|-|198.51.100.10|claude-web' || fail "claude-web rule removed"
  has_rule '9000/tcp|-|198.51.100.10|cw-access:examplesite-old' || fail "other site's rule removed"
  [[ -e "$(flag examplesite)" ]] && fail "flag left"
}

test_off_reports_leftover() {
  run on examplesite
  touch "$T/ufw.nodelete"
  run off examplesite; bad_exit $? "ufw refuses delete"
  grep -qi "не удалось" "$T/err" || fail "stderr: $(cat "$T/err")"
  [[ -e "$(flag examplesite)" ]] && fail "flag must go even when ufw fails"
}

test_rejects_bad_ids() {
  local id
  for id in '../x' 'tailscale2' '' 'Crowd' '-x' "$(printf 'a%.0s' {1..33})"; do
    run on "$id"; bad_exit $? "id '$id'"
  done
  run on examplesite extra; bad_exit $? "extra argument"
  run on; bad_exit $? "missing id"
  grep -q 'ufw allow' "$T/calls.log" && fail "ufw allow was called"
  ls "$R/run/claude-web/access/"*.on 2>/dev/null && fail "flag created"
}

test_rejects_bad_registry() {
  local conf
  for conf in 'PORT=443' 'PORT=80' 'PORT=8787' 'PORT=999' 'PORT=70000' 'PORT=abc' 'UPSTREAM=10.0.0.1:80' 'UPSTREAM=127.0.0.1:5173 x'; do
    printf 'NAME=ExampleSite\nPORT=8443\nUPSTREAM=127.0.0.1:5173\n%s\n' "$conf" > "$R/etc/claude-web/sites/examplesite.conf"
    run on examplesite; bad_exit $? "$conf"
  done
  grep -q 'ufw allow' "$T/calls.log" && fail "ufw allow was called"
  [[ -e "$(flag examplesite)" ]] && fail "flag created"
}

test_rejects_ssh_port() {
  echo 2222 > "$T/sshd.port"
  printf 'NAME=X\nPORT=2222\nUPSTREAM=127.0.0.1:5173\n' > "$R/etc/claude-web/sites/examplesite.conf"
  run on examplesite; bad_exit $? "sshd port"
}

test_works_when_sshd_fails() {
  touch "$T/sshd.missing"
  run on examplesite; ok_exit $?
  [[ -e "$(flag examplesite)" ]] || fail "no flag"
}

test_has_rules_sees_long_status() {
  local i
  echo '8443/tcp|-|198.51.100.10|cw-access:examplesite' > "$T/ufw.rules"
  for i in $(seq 1 3000); do echo "$((10000 + i))/tcp|-|10.0.$((i / 250)).$((i % 250))|filler"; done >> "$T/ufw.rules"
  run expire; ok_exit $?
  assert_eq "$(rules_with cw-access:examplesite)" 0 "a flagless site's rule behind a long status was missed"
}

test_off_failure_leaves_marker() {
  run on examplesite
  touch "$T/ufw.nodelete"
  run off examplesite
  grep -q 'Не удалось удалить правила ufw' "$R/run/claude-web/access/examplesite.err" 2>/dev/null || fail "no error marker"
  rm "$T/ufw.nodelete"
  run expire; ok_exit $?
  [[ -e "$R/run/claude-web/access/examplesite.err" ]] && fail "marker left after the rules were cleaned"
  assert_eq "$(rules_with cw-access:examplesite)" 0 "rules left"
}

test_status_shows_error_and_expiring() {
  printf 'NAME=Other\nPORT=9443\nUPSTREAM=127.0.0.1:7000\n' > "$R/etc/claude-web/sites/other.conf"
  run on examplesite
  touch "$T/ufw.nodelete"
  run off examplesite
  run on other
  CW_ACCESS_NOW=$((NOW + 10800)) run status; ok_exit $?
  grep -q 'examplesite.*ошибка' "$T/out" || fail "status: $(cat "$T/out")"
  grep -q 'other.*выключается' "$T/out" || fail "status: $(cat "$T/out")"
}

# ---------- expire / sync ----------

test_expire_turns_off_expired() {
  run on examplesite
  CW_ACCESS_NOW=$((NOW + 10800)) run expire; ok_exit $?
  [[ -e "$(flag examplesite)" ]] && fail "flag left"
  assert_eq "$(rules_with cw-access:examplesite)" 0 "rules left"
}

test_expire_keeps_valid() {
  run on examplesite
  CW_ACCESS_NOW=$((NOW + 10740)) run expire; ok_exit $?
  [[ -e "$(flag examplesite)" ]] || fail "flag removed"
  assert_eq "$(rules_with cw-access:examplesite)" 4 "rules"
}

test_expire_cleans_flagless() {
  run on examplesite
  rm "$(flag examplesite)"
  run expire; ok_exit $?
  assert_eq "$(rules_with cw-access:examplesite)" 0 "rules left"
}

test_expire_drops_unregistered() {
  run on examplesite
  rm "$R/etc/claude-web/sites/examplesite.conf"
  run expire; ok_exit $?
  [[ -e "$(flag examplesite)" ]] && fail "flag left"
  assert_eq "$(rules_with cw-access:examplesite)" 0 "rules left"
}

test_sync_follows_allowlist() {
  run on examplesite
  printf '198.51.100.10\n' > "$R/etc/claude-web/allowed-ips"
  CW_ACCESS_NOW=$((NOW + 60)) run sync; ok_exit $?
  has_rule '8443/tcp|-|198.51.100.10|cw-access:examplesite' || fail "kept IP lost"
  has_rule '8443/tcp|-|198.51.100.20|cw-access:examplesite' && fail "removed IP still allowed"
  has_rule '8443/tcp|tailscale0|Anywhere|cw-access:examplesite' || fail "tailscale0 rule lost"
  assert_eq "$(grep '^until=' "$(flag examplesite)")" "until=$((NOW + 10800))" "sync must not move the timer"
}

test_sync_skips_disabled() {
  printf '198.51.100.10\n1.2.3.4\n' > "$R/etc/claude-web/allowed-ips"
  run sync; ok_exit $?
  assert_eq "$(rules_with cw-access:examplesite)" 0 "a disabled site got rules"
}

# ---------- render ----------

test_render_writes_site_file() {
  echo stale > "$R/etc/caddy/sites.d/site-old.caddy"
  echo keep > "$R/etc/caddy/sites.d/other.caddy"
  run render; ok_exit $?
  local f="$R/etc/caddy/sites.d/site-examplesite.caddy"
  [[ -f $f ]] || { fail "no site file"; return; }
  for s in 'https://203.0.113.10:8443 {' 'import server_tls' 'try_files examplesite.on' "root $R/run/claude-web/access" \
    'reverse_proxy 127.0.0.1:5173' "import $R/etc/claude-web/caddy-allow.conf" 'https://my-vps.tailnet-example.ts.net:8443 {' \
    'not remote_ip 100.64.0.0/10 fd7a:115c:a1e0::/48'; do
    grep -qF -- "$s" "$f" || fail "site file lacks: $s"
  done
  [[ -e "$R/etc/caddy/sites.d/site-old.caddy" ]] && fail "stale site file kept"
  [[ -e "$R/etc/caddy/sites.d/other.caddy" ]] || fail "foreign file removed"
  grep -q 'caddy validate' "$T/calls.log" || fail "not validated"
  grep -q 'systemctl reload caddy' "$T/calls.log" || fail "not reloaded"
}

test_render_no_reload() {
  run render --no-reload; ok_exit $?
  [[ -f "$R/etc/caddy/sites.d/site-examplesite.caddy" ]] || fail "no site file"
  grep -q 'caddy validate\|reload caddy' "$T/calls.log" && fail "validated or reloaded"
}

test_render_restores_on_invalid() {
  run render
  local before; before="$(cat "$R/etc/caddy/sites.d/site-examplesite.caddy")"
  : > "$T/calls.log"
  sed -i 's/5173/6000/' "$R/etc/claude-web/sites/examplesite.conf"
  printf 'NAME=B\nPORT=9443\nUPSTREAM=127.0.0.1:7000\n' > "$R/etc/claude-web/sites/b.conf"
  echo 1 > "$T/caddy.validate"
  run render; bad_exit $? "invalid caddy config"
  assert_eq "$(cat "$R/etc/caddy/sites.d/site-examplesite.caddy")" "$before" "restored site file"
  [[ -e "$R/etc/caddy/sites.d/site-b.caddy" ]] && fail "new site file kept after failed validation"
  grep -q 'reload caddy' "$T/calls.log" && fail "reloaded after failed validation"
}

# ---------- misc ----------

test_lock_serialises() {
  mkdir -p "$R/run/claude-web/access"
  flock "$R/run/claude-web/access/.lock" sleep 2 &
  sleep 0.3
  local start=$SECONDS
  run on examplesite; ok_exit $?
  wait
  (( SECONDS - start >= 1 )) || fail "on did not wait for the lock"
}

test_status_lists_sites() {
  printf 'NAME=Other\nPORT=9443\nUPSTREAM=127.0.0.1:7000\n' > "$R/etc/claude-web/sites/other.conf"
  run on examplesite
  run status; ok_exit $?
  grep -q 'examplesite.*включён' "$T/out" || fail "status: $(cat "$T/out")"
  grep -q 'other.*выключен' "$T/out" || fail "status: $(cat "$T/out")"
}

# ---------- Tailscale ----------

ts_installed() { touch "$T/units/tailscaled.exists"; }

test_ts_on_starts_and_flags() {
  ts_installed
  run on tailscale; ok_exit $?
  grep -q 'systemctl start tailscaled' "$T/calls.log" || fail "tailscaled not started"
  [[ -e "$T/units/tailscaled" ]] || fail "tailscaled not active"
  assert_eq "$(grep '^until=' "$(flag tailscale)")" "until=$((NOW + 36000))" "flag until"
}

test_ts_on_fails_when_start_fails() {
  ts_installed
  touch "$T/units/tailscaled.nostart"
  run on tailscale; bad_exit $? "start failed"
  [[ -e "$(flag tailscale)" ]] && fail "flag written although tailscaled did not start"
}

test_ts_off_stops_and_unflags() {
  ts_installed
  run on tailscale
  run off tailscale; ok_exit $?
  [[ -e "$T/units/tailscaled" ]] && fail "tailscaled still active"
  [[ -e "$(flag tailscale)" ]] && fail "flag left"
}

test_ts_off_reports_still_active() {
  ts_installed
  run on tailscale
  touch "$T/units/tailscaled.sticky"
  run off tailscale; bad_exit $? "tailscaled refuses to stop"
  grep -q 'Tailscale' "$T/err" || fail "stderr: $(cat "$T/err")"
  [[ -e "$(flag tailscale)" ]] && fail "flag must go even when stop fails"
}

test_ts_absent() {
  run on tailscale; bad_exit $? "no tailscaled unit"
  grep -q 'Tailscale не установлен' "$T/err" || fail "stderr: $(cat "$T/err")"
  run status; ok_exit $?
  grep -qi tailscale "$T/out" && fail "status lists Tailscale: $(cat "$T/out")"
  run expire; ok_exit $?
  grep -q 'systemctl stop' "$T/calls.log" && fail "expire touched a missing tailscaled"
}

test_ts_off_failure_leaves_marker() {
  ts_installed
  run on tailscale
  touch "$T/units/tailscaled.sticky"
  run off tailscale
  [[ -s "$R/run/claude-web/access/tailscale.err" ]] || fail "no error marker"
  rm "$T/units/tailscaled.sticky"
  run off tailscale; ok_exit $?
  [[ -e "$R/run/claude-web/access/tailscale.err" ]] && fail "marker left after a clean off"
}

test_expire_ts_expired() {
  ts_installed
  run on tailscale
  CW_ACCESS_NOW=$((NOW + 36000)) run expire; ok_exit $?
  [[ -e "$T/units/tailscaled" ]] && fail "tailscaled still active"
  [[ -e "$(flag tailscale)" ]] && fail "flag left"
}

test_expire_ts_keeps_valid() {
  ts_installed
  run on tailscale
  CW_ACCESS_NOW=$((NOW + 35940)) run expire; ok_exit $?
  [[ -e "$T/units/tailscaled" ]] || fail "tailscaled stopped early"
}

test_expire_ts_unflagged_active() {
  ts_installed
  touch "$T/units/tailscaled"
  run expire; ok_exit $?
  [[ -e "$T/units/tailscaled" ]] && fail "tailscaled running without a flag was left on"
}

test_ts_never_calls_tailscale_cli() {
  ts_installed
  run on tailscale; run off tailscale; run on tailscale
  CW_ACCESS_NOW=$((NOW + 36000)) run expire
  run status
  grep -q '^tailscale ' "$T/calls.log" && fail "tailscale CLI used: $(grep '^tailscale ' "$T/calls.log")"
  return 0
}

test_status_shows_tailscale() {
  ts_installed
  run on tailscale
  run status; ok_exit $?
  grep -q '^tailscale .*включён' "$T/out" || fail "status: $(cat "$T/out")"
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
