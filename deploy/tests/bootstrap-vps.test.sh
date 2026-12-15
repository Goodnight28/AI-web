#!/usr/bin/env bash
# Exercise discovery and interrupted phase transitions without privileges or a live server.
set -euo pipefail
test_dir=$(mktemp -d)
trap 'rm -rf "$test_dir"' EXIT
installer=$(cd "$(dirname "$0")/.." && pwd)/bootstrap-vps.sh
export installer test_dir
source "$installer"

reject() {
  local expected=$1
  shift
  if "$@" > "$test_dir/out" 2>&1; then echo "Unexpected success: $*" >&2; exit 1; fi
  grep -F "$expected" "$test_dir/out" >/dev/null || { cat "$test_dir/out" >&2; exit 1; }
}

public_ip=93.184.216.34
SSH_CONNECTION="8.8.8.8 49000 10.1.0.4 2202"
read_connection
[[ $peer_ip == 8.8.8.8 && $ssh_port == 2202 ]]
export public_ip SSH_CONNECTION
reject 'порт SSH' env SSH_CONNECTION="8.8.8.8 1 10.1.0.4 65536" bash -c 'source "$installer"; read_connection'
reject 'Порт SSH совпадает' env SSH_CONNECTION="8.8.8.8 1 10.1.0.4 443" bash -c 'source "$installer"; read_connection'
reject 'Порт SSH совпадает' env SSH_CONNECTION="8.8.8.8 1 10.1.0.4 9443" bash -c 'source "$installer"; read_connection'
reject 'публичный IPv4' env public_ip=127.0.0.1 bash -c 'source "$installer"; read_connection'
reject 'публичный IPv4' env public_ip=224.0.0.1 bash -c 'source "$installer"; read_connection'
reject 'публичный IPv4' env SSH_CONNECTION="10.1.0.1 1 10.1.0.4 22" bash -c 'source "$installer"; read_connection'
echo 'PASS SSH source, public IP and custom port'

mkdir "$test_dir/bin"
for command in systemctl ss ufw nft iptables-save ip6tables-save; do
  cat > "$test_dir/bin/$command" <<'STUB'
#!/usr/bin/env bash
case "$(basename "$0") $*" in
  'systemctl cat '*) [[ -s "$test_dir/unit" && $2 == "$(cat "$test_dir/unit").service" ]] ;;
  'ss -H -ltnu') cat "$test_dir/sockets" ;;
  'ufw status') cat "$test_dir/ufw-status" ;;
  'ufw show added') cat "$test_dir/ufw-added" ;;
  'nft list ruleset') cat "$test_dir/nft" ;;
  'iptables-save '*|'ip6tables-save '*) cat "$test_dir/iptables" ;;
  *) exit 55 ;;
esac
STUB
  chmod +x "$test_dir/bin/$command"
done
export PATH="$test_dir/bin:$PATH" ssh_port
printf "Added user rules (see 'ufw status' for running firewall):\n" > "$test_dir/ufw-added"
echo 'Status: inactive' > "$test_dir/ufw-status"
touch "$test_dir/iptables" "$test_dir/nft"
cat > "$test_dir/sockets" <<'FIXTURE'
tcp LISTEN 0 128 0.0.0.0:2202 0.0.0.0:*
tcp LISTEN 0 128 [::]:2202 [::]:*
udp UNCONN 0 0 10.1.0.4%eth0:68 0.0.0.0:*
udp UNCONN 0 0 127.0.0.53%lo:53 0.0.0.0:*
FIXTURE
check_clean_network
echo 'tcp LISTEN 0 128 [::]:8080 [::]:*' >> "$test_dir/sockets"
reject '[::]:8080' bash -c 'source "$installer"; check_clean_network'
sed -i.bak '/8080/d' "$test_dir/sockets"
echo 'tcp LISTEN 0 128 127.0.0.1:8787 0.0.0.0:*' >> "$test_dir/sockets"
reject '127.0.0.1:8787' bash -c 'source "$installer"; check_clean_network'
sed -i.bak '/8787/d' "$test_dir/sockets"
echo 'tcp LISTEN 0 128 127.0.0.1:9443 0.0.0.0:*' >> "$test_dir/sockets"
reject '127.0.0.1:9443' bash -c 'source "$installer"; check_clean_network'
sed -i.bak '/9443/d' "$test_dir/sockets"
echo 'ufw allow 22/tcp' >> "$test_dir/ufw-added"
reject 'правила UFW' bash -c 'source "$installer"; check_clean_network'
sed -i.bak '/^ufw/d' "$test_dir/ufw-added"
echo 'Status: active' > "$test_dir/ufw-status"
reject 'работает UFW' bash -c 'source "$installer"; check_clean_network'
echo 'Status: inactive' > "$test_dir/ufw-status"
echo 'table inet filter {}' > "$test_dir/nft"
reject 'nftables' bash -c 'source "$installer"; check_clean_network'
: > "$test_dir/nft"
echo '-A INPUT -j DROP' > "$test_dir/iptables"
reject 'сетевого фильтра' bash -c 'source "$installer"; check_clean_network'
: > "$test_dir/iptables"
echo tailscaled > "$test_dir/unit"
reject 'tailscaled' bash -c 'source "$installer"; check_clean_network'
echo 'PASS refuses existing listeners, firewall and network services'

export state="$test_dir/state"
mkdir "$state"
reject 'AIWEB_STAGE server' bash -c 'source "$installer"; phase server false'
[[ ! -e $state/server.ok ]]
phase server true >/dev/null
phase server false >/dev/null
[[ -f $state/server.ok ]]
echo 'PASS interrupted phase resumes and completed phase is skipped'

check_caddy_config "$test_dir/Caddyfile"
printf 'original managed configuration\n' > "$state/Caddyfile"
cp "$state/Caddyfile" "$test_dir/Caddyfile"
check_caddy_config "$test_dir/Caddyfile"
printf '%s\n' '# Managed by claude-web/deploy/setup-root.sh' 'custom modifications' > "$test_dir/Caddyfile"
reject 'изменилась вне мастера' bash -c 'source "$installer"; check_caddy_config "$test_dir/Caddyfile"'
echo 'PASS preserves Caddy edits on interrupted installations'

source="$test_dir/payload"
mkdir -p "$source/deploy"
echo '[[ $1 == on ]] || exit 1; echo on >> "$test_dir/mobile.calls"' > "$source/deploy/mobile-access.sh"
phase mobile configure_mobile
phase mobile configure_mobile
[[ $(cat "$test_dir/mobile.calls") == on ]]
awk '/^  verify_server$/{s=NR} /^  failed_stage=mobile; phase mobile configure_mobile$/{m=NR} /^  touch .*ready/{r=NR} END{exit !(s && s<m && m<r)}' "$installer"
echo 'PASS the default VPS install enables mobile once after service health and before readiness'
