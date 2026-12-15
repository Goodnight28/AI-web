#!/usr/bin/env bash
# First installation on a dedicated Ubuntu VPS, from the desktop app's private release directory.
set -Eeuo pipefail

fail() { printf 'AIWEB_ERROR %s\n' "$*" >&2; exit 1; }
announce() { printf 'AIWEB_STAGE %s\n' "$1"; }

read_connection() {
  local peer_port local_ip extra
  read -r peer_ip peer_port local_ip ssh_port extra <<< "${SSH_CONNECTION:-}"
  [[ -n $ssh_port && -z $extra ]] || fail 'Для установки требуется прямое подключение по SSH.'
  [[ $ssh_port =~ ^[1-9][0-9]{0,4}$ ]] && (( ssh_port <= 65535 )) || fail 'Не удалось определить порт SSH.'
  [[ $ssh_port != 80 && $ssh_port != 443 && $ssh_port != 8787 && $ssh_port != 9443 ]] || fail 'Порт SSH совпадает с одним из портов AI-web.'
  python3 - "$public_ip" "$peer_ip" <<'PY' || fail 'Укажите публичный IPv4 сервера и подключитесь к нему напрямую по SSH.'
import ipaddress, sys
def public(address):
    ip = ipaddress.IPv4Address(address)
    return ip.is_global and not ip.is_multicast and not ip.is_reserved
try:
    sys.exit(0 if all(public(value) for value in sys.argv[1:]) else 1)
except ValueError:
    sys.exit(1)
PY
}

# ss columns are Netid, State, Recv-Q, Send-Q, Local, Peer. Keep system DNS, NTP
# on loopback and the DHCP client on a clean cloud image. Reject other public services.
conflicting_listeners() {
  awk -v ssh="$ssh_port" '
    { addr=$5; port=addr; sub(/^.*:/, "", port); sub(/:[^:]+$/, "", addr) }
    port == 80 || port == 443 || port == 8787 || port == 9443 {print $5; next}
    addr ~ /^(127\.|\[::1\]$)/ {next}
    $1 == "tcp" && port == ssh {next}
    $1 == "udp" && (port == 68 || port == 546) {next}
    {print $5}
  '
}

check_clean_network() {
  local busy rules command unit
  for unit in caddy tailscaled nginx apache2 docker firewalld; do
    if systemctl cat "$unit.service" >/dev/null 2>&1; then
      fail "На VPS уже установлен $unit. Для автоматической установки нужен отдельный чистый сервер."
    fi
  done
  busy=$(ss -H -ltnu | conflicting_listeners)
  [[ -z $busy ]] || fail "На VPS уже есть службы с сетевыми портами: ${busy//$'\n'/, }."
  if command -v ufw >/dev/null; then
    [[ $(ufw status) == 'Status: inactive' ]] || fail 'На VPS уже работает UFW. Установка сохранит текущие сетевые настройки.'
    rules=$(ufw show added)
    if grep -Eq '^ufw[[:space:]]' <<< "$rules"; then
      fail 'На VPS уже заданы правила UFW. Для установки нужен чистый сервер.'
    fi
  fi
  if command -v nft >/dev/null; then
    rules=$(nft list ruleset)
    [[ -z $rules ]] || fail 'На VPS уже настроен сетевой фильтр nftables.'
  fi
  for command in iptables-save ip6tables-save; do
    if command -v "$command" >/dev/null; then
      rules=$("$command")
      if grep -Eq '^-A |^:[^ ]+ (DROP|REJECT) ' <<< "$rules"; then
        fail 'На VPS уже заданы правила сетевого фильтра.'
      fi
    fi
  done
}

initialize() {
  local location
  if [[ -d $state && -f $state/target ]]; then
    [[ ! -L $state && ! -L $state/target && $(stat -c '%u:%a' "$state") == 0:700 ]] || fail 'Нельзя проверить владельца сохранённой установки.'
    [[ $(<"$state/target") == "$public_ip" ]] || fail 'Предыдущая установка настроена на другой адрес.'
    return
  fi
  for location in "$state" /etc/claude-web /etc/caddy /home/dev /etc/sudoers.d/claude-web-access \
      /usr/local/sbin/claude-web-access /usr/local/sbin/claude-web-mobile /usr/local/sbin/claude-web-allow-ip /etc/systemd/system/claude-web-access.{service,timer} \
      /etc/apparmor.d/claude-web-login-browser; do
    [[ ! -e $location && ! -L $location ]] || fail "На VPS уже существует $location. Выберите готовый сервер или чистый VPS."
  done
  if getent passwd dev >/dev/null || getent group dev >/dev/null; then
    fail 'Пользователь или группа dev уже существуют. Для установки нужен чистый VPS.'
  fi
  check_clean_network
  local draft
  draft=$(mktemp -d /var/lib/.ai-web-bootstrap.XXXXXXXX)
  # Capture the entire release before claiming this server. Every retry uses the same payload.
  mkdir "$draft/release"
  cp -R "$source"/{server,web,deploy} "$draft/release/"
  printf '%s\n' "$public_ip" > "$draft/target"
  mv -T "$draft" "$state"
}

# The desktop may lose SSH at any point. Mark a phase only after it has succeeded.
phase() {
  local name=$1
  announce "$name"
  if [[ ! -e $state/$name.ok ]]; then
    "$2"
    touch "$state/$name.ok"
  fi
}

repair_packages() {
  # A disconnected SSH session can interrupt dpkg after unpacking a package.
  if [[ -n $(dpkg --audit) ]]; then
    dpkg --configure -a || apt-get -o DPkg::Lock::Timeout=180 --fix-broken -y install
  fi
}

packages() {
  repair_packages
  apt-get -o DPkg::Lock::Timeout=180 update -q
  apt-get -o DPkg::Lock::Timeout=180 install -y --no-install-recommends \
    ca-certificates curl xz-utils sudo ufw dbus-user-session apparmor tmux git libatomic1 \
    xvfb xauth x11vnc xclip x11-xkb-utils xkb-data fonts-liberation \
    libgtk-3-0t64 libasound2t64 libgbm1 libnss3 libxss1 libxshmfence1 libcups2t64
  if ! getent passwd dev >/dev/null; then useradd --create-home --user-group --shell /bin/bash dev; fi
  [[ $(getent passwd dev | cut -d: -f6) == "$app_home" ]] || fail 'Домашний каталог пользователя dev не соответствует установке.'
}

as_dev() {
  runuser -u dev -- env -i -C "$app_home" HOME="$app_home" USER=dev LOGNAME=dev LANG=C.UTF-8 \
    PATH="$app_home/.local/bin:/usr/local/bin:/usr/bin:/bin" XDG_RUNTIME_DIR="/run/user/$(id -u dev)" "$@"
}

install_server() {
  local node_file=node-v24.21.0-linux-x64.tar.xz
  local node_sha=fd8e59d5a511510f6a298afb548f18c7d2b1be404d8b4a27d94fbe49f56cb2d6
  curl -fsSL --retry 3 "https://nodejs.org/dist/v24.21.0/$node_file" -o "$state/$node_file"
  (cd "$state" && printf '%s  %s\n' "$node_sha" "$node_file" | sha256sum --check --status) || fail 'Не удалось подтвердить контрольную сумму Node.js.'
  as_dev mkdir -p "$app_home/.local/share/ai-web-node" "$app_home/.local/bin" "$app_home/.config/systemd/user" "$app_dir"
  as_dev tar --no-same-owner -xJ --strip-components=1 -C "$app_home/.local/share/ai-web-node" < "$state/$node_file"
  as_dev ln -sfn "$app_home/.local/share/ai-web-node/bin/node" "$app_home/.local/bin/node"
  as_dev ln -sfn "$app_home/.local/share/ai-web-node/bin/npm" "$app_home/.local/bin/npm"
  # Every write below /home/dev runs as dev, including unpacking and dependency lifecycle hooks.
  tar -C "$release" -cf - server web deploy | as_dev tar --no-same-owner -xf - -C "$app_dir"
  as_dev install -m 755 "$app_dir/deploy/claude-web" "$app_home/.local/bin/claude-web"
  as_dev install -m 644 "$app_dir/deploy/claude-web.service" "$app_home/.config/systemd/user/"
  as_dev npm --prefix "$app_dir/server" ci --omit=dev --no-audit --no-fund
  as_dev node --input-type=module - "$app_dir/server/src/config.ts" "https://$public_ip" <<'JS'
const { ensureDirs, loadConfig, saveConfig } = await import(process.argv[2]);
const origin = process.argv[3];
ensureDirs();
const config = loadConfig();
if (!config.publicOrigins.includes(origin)) saveConfig({ ...config, publicOrigins: [...config.publicOrigins, origin] });
JS
}

install_providers() {
  as_dev bash "$app_dir/deploy/install-codex.sh"
  as_dev "$app_home/.local/share/claude-web/codex/bin/codex" --version
  as_dev bash "$app_dir/deploy/install-login-browser.sh"
  if [[ -e $app_home/.local/share/claude-web/login-browser/sandbox-required ]]; then
    bash "$release/deploy/enable-login-browser-sandbox.sh" dev
  fi
}

check_caddy_config() {
  local config=$1
  [[ ! -L $config ]] || fail 'Конфигурация Caddy в этой установке была заменена ссылкой.'
  [[ ! -e $config ]] && return
  [[ -f $state/Caddyfile ]] && cmp -s "$state/Caddyfile" "$config" && return
  local conffiles checksum
  conffiles=$(dpkg-query -W -f='${Conffiles}' caddy 2>/dev/null || true)
  checksum=$(awk '$1 == "/etc/caddy/Caddyfile" {print $2}' <<< "$conffiles")
  [[ -n $checksum && $(md5sum "$config" | cut -d' ' -f1) == "$checksum" ]] ||
    fail 'Конфигурация Caddy изменилась вне мастера. Автоматическая установка остановлена.'
}

configure_network() {
  # The accepted SSH socket knows the real SSH port even on Ubuntu's ssh.socket activation.
  local -a allowed=("$peer_ip")
  if [[ ! -e $state/network.started ]]; then
    check_clean_network
    touch "$state/network.started"
  else
    repair_packages
    # Do not replace a Caddyfile installed independently between bootstrap attempts.
    check_caddy_config /etc/caddy/Caddyfile
    if systemctl cat tailscaled.service >/dev/null 2>&1; then fail 'На VPS обнаружен Tailscale. Автоматическая установка остановлена.'; fi
  fi
  if [[ -f /etc/claude-web/allowed-ips ]]; then
    mapfile -t allowed < <(awk '!/^#/ && NF && !seen[$1]++ {print $1}' /etc/claude-web/allowed-ips)
    if ! grep -Fxq "$peer_ip" /etc/claude-web/allowed-ips; then allowed+=("$peer_ip"); fi
  fi
  if YES=1 SERVER_IP="$public_ip" SSH_PORT="$ssh_port" REQUIRE_PUBLIC_TLS=1 CADDY_CONFIG_RECEIPT="$state/Caddyfile" \
      bash "$release/deploy/setup-root.sh" "${allowed[@]}"; then
    return
  else
    local code=$?
    if [[ $code == 75 ]]; then fail 'Не удалось получить сертификат HTTPS. Проверьте доступность порта 80 в панели VPS и повторите установку.'; fi
    fail 'Не удалось настроить Caddy или сетевой фильтр. Проверьте доступ VPS к репозиторию Caddy и повторите установку.'
  fi
}

verify_server() {
  # Never rewrite configuration or restart a running instance on a repeated launch.
  if ! grep -Fxq "$peer_ip" /etc/claude-web/allowed-ips; then /usr/local/sbin/claude-web-allow-ip add "$peer_ip"; fi
  loginctl enable-linger dev
  systemctl start "user@$(id -u dev).service"
  as_dev systemctl --user daemon-reload
  as_dev systemctl --user enable --now claude-web.service
  curl -fsS --noproxy '*' --retry 15 --retry-all-errors --retry-delay 1 --max-time 4 \
    --header "X-Forwarded-For: $peer_ip" http://127.0.0.1:8787/api/auth/status |
    python3 -c 'import json,sys; assert type(json.load(sys.stdin)["configured"]) is bool' ||
    fail 'Служба AI-web не ответила. Повторите запуск мастера для проверки.'
  python3 - "$public_ip" <<'PY' || fail 'Сертификат HTTPS не прошёл проверку.'
import socket, ssl, sys
with socket.create_connection(('127.0.0.1', 443), timeout=5) as conn:
    with ssl.create_default_context().wrap_socket(conn, server_hostname=sys.argv[1]):
        pass
PY
}

# Never execute code from the app user's home as root. The Mac uploads a private
# release under /root. The service must be healthy before enabling the public port.
configure_mobile() {
  # Exercise the same narrowly scoped permission the web service uses.
  as_dev sudo -n /usr/local/sbin/claude-web-access on @mobile ||
    fail 'Не удалось настроить вход с телефона. Проверьте порт 9443 и повторите настройку.'
}

main() {
  local public_ip=${1:-} peer_ip ssh_port failed_stage=preflight
  local source state=/var/lib/ai-web-bootstrap
  local release="$state/release"
  local app_home=/home/dev app_dir=/home/dev/Projects/My/claude-web
  export LC_ALL=C DEBIAN_FRONTEND=noninteractive
  # SSH extraction uses 077; package-managed files and Caddy includes must be readable by their services.
  umask 022
  announce preflight
  [[ $# == 1 && $EUID == 0 ]] || fail 'Укажите IPv4 и подключитесь как root.'
  [[ -r /etc/os-release ]] || fail 'Нужна Ubuntu 24.04 x86_64 с systemd.'
  # shellcheck disable=SC1091
  . /etc/os-release
  [[ ${ID:-} == ubuntu && ${VERSION_ID:-} == 24.04 && $(uname -m) == x86_64 && -d /run/systemd/system ]] ||
    fail 'Автоматическая установка поддерживает Ubuntu 24.04 x86_64 с systemd.'
  read_connection
  source=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
  [[ -f $source/web/dist/index.html && -f $source/server/package-lock.json && -f $source/deploy/setup-root.sh ]] ||
    fail 'В пакете установки отсутствуют файлы сервера.'
  exec 9>/run/ai-web-bootstrap.lock
  flock -n 9 || fail 'На этом VPS уже выполняется установка. Дождитесь её завершения.'
  initialize
  trap 'fail "Ошибка на этапе $failed_stage (строка $LINENO). Повторите установку после устранения причины."' ERR
  failed_stage=packages; phase packages packages
  failed_stage=server; phase server install_server
  failed_stage=providers; phase providers install_providers
  failed_stage=network; phase network configure_network
  failed_stage=health; announce health
  verify_server
  failed_stage=mobile; phase mobile configure_mobile
  touch "$state/ready"
  trap - ERR
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then main "$@"; fi
