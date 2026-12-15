#!/usr/bin/env bash
# Tests for the deploy scripts around claude-web-access (no root: structure, syntax, generated Caddy config).
#   bash deploy/tests/deploy.test.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
D="$HERE/.."
fails=0
fail() { echo "FAIL $CUR: $*"; fails=$((fails + 1)); }

test_syntax() {
  local f
  for f in setup-root.sh claude-web-allow-ip claude-web-access mobile-access.sh; do
    bash -n "$D/$f" || fail "$f"
  done
}

test_setup_has_no_extra_ports() {
  grep -n 'extra-ports\|GUARDED_PORTS' "$D/setup-root.sh" "$D/claude-web-allow-ip" && fail "leftover extra-ports logic"
  return 0
}

# The Caddyfile setup-root.sh writes, plus a site file rendered by the helper, must load in Caddy:
# one TLS policy for the IP (shared via the server_tls snippet), and the site gated by its flag.
caddy_with_site() {
  local mode=$1 T R
  T="$(mktemp -d)"
  R="$T/root"
  mkdir -p "$R/etc/caddy" "$R/etc/claude-web/sites" "$R/run"
  printf 'NAME=ExampleSite\nPORT=8443\nUPSTREAM=127.0.0.1:5173\n' > "$R/etc/claude-web/sites/examplesite.conf"
  printf 'PUBLIC_IP=203.0.113.10\nTAILSCALE_HOST=my-vps.tailnet-example.ts.net\n' > "$R/etc/claude-web/hosts"
  echo '@denied not remote_ip 198.51.100.10 198.51.100.20' > "$R/etc/claude-web/caddy-allow.conf"
  awk '/^write_caddyfile\(\) \{/{f=1} /^start_caddy\(\) \{/{f=0} f' "$D/setup-root.sh" | sed "s#/etc/#$R/etc/#g" > "$T/fn.sh"
  (
    SERVER_IP=203.0.113.10 APP_PORT=8787
    # shellcheck disable=SC1091
    source "$T/fn.sh"
    write_caddyfile "$mode"
  )
  CW_ACCESS_TEST_ROOT="$R" "$D/claude-web-access" render --no-reload || fail "render failed"
  (
    source "$D/mobile-access.sh"
    render_mobile 203.0.113.10
  ) > "$R/etc/caddy/sites.d/ai-web-mobile.caddy"
  caddy adapt --config "$R/etc/caddy/Caddyfile.new" --adapter caddyfile 2> "$T/adapt.err" > "$T/adapt.json" || fail "adapt: $(tail -2 "$T/adapt.err")"
  python3 - "$T/adapt.json" "$mode" <<'EOF' || fail "$mode: unexpected Caddy config"
import json, sys
d = json.load(open(sys.argv[1]))
servers = {s["listen"][0]: s for s in d["apps"]["http"]["servers"].values()}
assert sorted(servers) == [":443", ":80", ":8443", ":9443"], sorted(servers)
mobile = json.dumps(servers[":9443"]).lower()
assert "x-cw-mobile" in mobile and "203.0.113.10:9443" in mobile and "127.0.0.1:8787" in mobile, mobile
assert "x-cw-mobile" not in json.dumps(servers[":443"]).lower()
assert "__Host-cw" in json.dumps(servers[":8443"])
pols = d["apps"]["tls"]["automation"]["policies"]
ip = [p for p in pols if p["subjects"] == ["203.0.113.10"]]
assert len(ip) == 1, pols
want = "acme" if sys.argv[2] == "acme" else "internal"
assert [i["module"] for i in ip[0]["issuers"]] == [want], ip
site = json.dumps(servers[":8443"])
assert "examplesite.on" in site and "127.0.0.1:5173" in site and "my-vps.tailnet-example.ts.net" in site, site[:300]
EOF
  rm -rf "$T"
}

test_caddyfile_with_site_adapts_acme() { caddy_with_site acme; }
test_caddyfile_with_site_adapts_internal() { caddy_with_site internal; }

test_allow_ip_calls_sync() {
  local branch
  for branch in add remove; do
    awk -v b="  $branch)" '$0 == b {f=1; next} f && /^    ;;/ {exit} f' "$D/claude-web-allow-ip" > /tmp/cw-branch.$$
    grep -q 'reload' /tmp/cw-branch.$$ || fail "$branch: no reload"
    awk '/reload/{r=1} r && /claude-web-access sync/{ok=1} END{exit !ok}' /tmp/cw-branch.$$ || fail "$branch: no 'claude-web-access sync' after reload"
  done
  rm -f /tmp/cw-branch.$$
}

test_units_and_sudoers_present() {
  local s="$D/claude-web-access.sudoers"
  [[ -f $s && -f "$D/claude-web-access.service" && -f "$D/claude-web-access.timer" ]] || { fail "missing files"; return; }
  local rendered; rendered="$(mktemp)"
  sed 's/@APP_USER@/dev/' "$s" > "$rendered"
  /usr/sbin/visudo -cf "$rendered" > /dev/null || fail "sudoers does not parse"
  grep -vE '^\s*(#|$)' "$rendered" | grep -qxF 'dev ALL=(root) NOPASSWD: /usr/local/sbin/claude-web-access on *, /usr/local/sbin/claude-web-access off *' \
    || fail "sudoers rule: $(grep -vE '^\s*(#|$)' "$rendered")"
  [[ $(grep -cvE '^\s*(#|$)' "$rendered") == 1 ]] || fail "sudoers has extra rules"
  rm -f "$rendered"
  grep -qx 'ExecStart=/usr/local/sbin/claude-web-access expire' "$D/claude-web-access.service" || fail "service ExecStart"
  grep -qx 'Type=oneshot' "$D/claude-web-access.service" || fail "service Type"
  grep -qx 'OnBootSec=10s' "$D/claude-web-access.timer" || fail "timer OnBootSec"
  grep -qx 'OnUnitActiveSec=60s' "$D/claude-web-access.timer" || fail "timer OnUnitActiveSec"
  grep -qx 'WantedBy=timers.target' "$D/claude-web-access.timer" || fail "timer WantedBy"
}

test_setup_installs_access() {
  local s="$D/setup-root.sh"
  grep -q 'install -m 755 "$HERE/claude-web-access" /usr/local/sbin/claude-web-access' "$s" || fail "helper not installed"
  grep -q 'visudo -cf' "$s" || fail "sudoers not validated"
  grep -q 'enable --now claude-web-access.timer' "$s" || fail "timer not enabled"
  grep -q 'TS_PERMIT_CERT_UID=caddy' "$s" || fail "no Tailscale cert permission for caddy"
  grep -q 'systemctl disable tailscaled' "$s" || fail "tailscaled still autostarts"
  grep -q '/etc/claude-web/hosts' "$s" || fail "hosts file not written"
  awk '/claude-web-access render --no-reload/{r=NR} /^start_caddy$/{s=NR} END{exit !(r && s && r < s)}' "$s" || fail "render must run before start_caddy"
  tail -n 40 "$s" | grep -q 'claude-web-access expire' || fail "expire not run at the end"
}

for t in $(declare -F | awk '{print $3}' | grep '^test_'); do
  CUR=$t
  before=$fails
  $t
  [[ $fails == "$before" ]] && echo "ok $t"
done
[[ $fails == 0 ]] && echo "all passed" || echo "$fails failure(s)"
exit $((fails > 0))
