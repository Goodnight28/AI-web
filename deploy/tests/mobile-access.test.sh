#!/usr/bin/env bash
# Run only a relocated copy with a temporary filesystem and simulated Ubuntu services.
set -euo pipefail
tmp="$(mktemp -d)"
tmp=$(cd "$tmp" && pwd -P)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/etc/caddy/sites.d" "$tmp/etc/claude-web/sites" "$tmp/run"
sed -e "s|/etc/|$tmp/etc/|g" -e "s|/run/|$tmp/run/|g" -e "s|/root/|$tmp/root/|g" -e "s|/usr/local/|$tmp/usr/local/|g" -e 's/\$EUID == 0/1 == 1/' \
  "$(dirname "$0")/../mobile-access.sh" > "$tmp/setup.sh"
source "$tmp/setup.sh"
echo PUBLIC_IP=203.0.113.12 > "$tmp/etc/claude-web/hosts"
printf 'import %s/etc/caddy/sites.d/*.caddy\nreverse_proxy 127.0.0.1:8787\n' "$tmp" > "$tmp/etc/caddy/Caddyfile"
file="$tmp/etc/caddy/sites.d/ai-web-mobile.caddy"
flag="$tmp/etc/claude-web/mobile-origin"
flock() { :; }
ss() { :; }
systemctl() { echo "$*" >> "$tmp/reloads"; }
runuser() { [[ ! -e "$tmp/invalid" ]]; }
curl() {
  [[ -f $flag && -f $file && ! -e $tmp/port ]] || return 1
  if [[ -e $tmp/old ]]; then echo '{"configured":true}'; else echo '{"mobile":true}'; fi
}
ufw() {
  case "$*" in
    status) echo 'Status: active' ;;
    'status numbered')
      echo '[ 1] 443/tcp ALLOW IN 198.51.100.1 # claude-web'
      if [[ -e $tmp/port ]]; then echo '[ 2] 9443/tcp ALLOW IN Anywhere # ai-web-mobile'; fi ;;
    'allow proto tcp from 0.0.0.0/0 to any port 9443 comment ai-web-mobile') touch "$tmp/port" ;;
    '--force delete 2') rm "$tmp/port" ;;
    *) echo "Unexpected rule $*" >&2; return 1 ;;
  esac
}
reject() {
  local result
  set +e
  (set -e; main on) > "$tmp/error" 2>&1
  result=$?
  set -e
  [[ $result != 0 && ! -e $file && ! -e $flag && ! -e $tmp/port ]]
}
touch "$tmp/invalid"
reject
rm "$tmp/invalid"
touch "$tmp/old"
reject
rm "$tmp/old"
echo PORT=9443 > "$tmp/etc/claude-web/sites/test.conf"
reject
rm "$tmp/etc/claude-web/sites/test.conf"
(main on)
[[ -f $tmp/port && $(cat "$flag") == https://203.0.113.12:9443 ]]
grep -qF 'header_up Host 203.0.113.12:9443' "$file"
(main on)
(main off)
[[ ! -e $file && ! -e $flag && ! -e $tmp/port ]]
echo 'PASS mobile setup, collision, rollback, idempotency and scoped removal'

bundle="$tmp/root/.ai-web-install.test/deploy"
mkdir -p "$bundle" "$tmp/usr/local/sbin"
cp "$tmp/setup.sh" "$bundle/mobile-access.sh"
echo 'echo unexpected > "$tmp/unexpected"' > "$bundle/claude-web-access"
source "$bundle/mobile-access.sh"
if (main migrate 203.0.113.99) >/dev/null 2>&1; then exit 1; fi
[[ ! -e $file && ! -e $flag && ! -e $tmp/port ]]
(main migrate 203.0.113.12)
[[ -f $flag && -f $tmp/port && ! -e $tmp/unexpected ]]
cmp "$bundle/mobile-access.sh" "$tmp/usr/local/sbin/claude-web-mobile"
(main off)
echo 'PASS existing VPS migration is restricted to the configured IP and staged bundle'
