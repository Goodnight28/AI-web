#!/usr/bin/env bash
# PWA listener for AI-web. The service account may only invoke "on" through claude-web-access.
set -euo pipefail

render_mobile() {
  cat <<CADDY
# Managed by AI-web mobile-access.sh
https://$1:9443 {
	import server_tls
	header -Server
	reverse_proxy 127.0.0.1:8787 {
		header_up Host $1:9443
		header_up X-CW-Mobile 1
	}
}
CADDY
}

fail() { echo "AIWEB_ERROR $*" >&2; exit 1; }
validate() {
  runuser -u caddy -- env HOME=/var/lib/caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
}

close_port() {
  # Only remove the rule we own. Never delete an unrelated SSH or site rule.
  local n
  while :; do
    n="$(ufw status numbered | awk '/^\[ *[0-9]+\].*# ai-web-mobile$/ && !n {sub(/^\[ */, ""); n=$1+0} END {print n}')"
    [[ -n "$n" ]] || break
    ufw --force delete "$n"
  done
}

migrate_helpers() {
  local dir=$1 site name refresh=0
  for site in /etc/caddy/sites.d/site-*.caddy; do
    [[ -e "$site" ]] || continue
    name=${site##*/site-}
    [[ -f /etc/claude-web/sites/${name%.caddy}.conf ]] &&
      grep -q '^# Managed by claude-web-access ' "$site" ||
      fail 'Обнаружена нестандартная конфигурация дополнительного сайта. Изменения не внесены.'
    grep -qF '__Host-cw' "$site" || refresh=1
  done
  if (( refresh )); then
    bash "$dir/claude-web-access" render || fail 'Не удалось защитить cookie на дополнительных сайтах.'
  fi
  install -m 755 "$dir/claude-web-access" /usr/local/sbin/claude-web-access
  install -m 755 "$dir/mobile-access.sh" /usr/local/sbin/claude-web-mobile
}

main() {
  [[ $EUID == 0 ]] || fail 'Запустите от root'
  local file=/etc/caddy/sites.d/ai-web-mobile.caddy flag=/etc/claude-web/mobile-origin
  [[ ! -L $file && ! -L $flag ]] || fail 'Обнаружена символическая ссылка'
  [[ ! -e $file ]] || grep -qxF '# Managed by AI-web mobile-access.sh' "$file" || fail "Чужой файл $file"
  export LC_ALL=C
  exec 9>/run/ai-web-mobile.lock
  flock 9
  case "${1:-}" in
    off)
      rm -f "$flag"
      close_port
      rm -f "$file"
      validate
      systemctl reload caddy
      echo 'Мобильный вход отключён. Привязки сохранены.'
      return ;;
    on) [[ $# == 1 ]] || fail 'Лишние аргументы' ;;
    migrate)
      [[ -f /etc/claude-web/hosts && -f /etc/caddy/Caddyfile ]] ||
        fail 'На этом VPS нет стандартной конфигурации AI-web с Caddy.'
      grep -qxF "PUBLIC_IP=${2:?}" /etc/claude-web/hosts || fail 'IPv4 не совпадает с адресом установленного AI-web.'
      ;;
    *) fail 'Использование: bash deploy/mobile-access.sh on|off' ;;
  esac
  grep -qxF 'import /etc/caddy/sites.d/*.caddy' /etc/caddy/Caddyfile || fail 'Нужна стандартная конфигурация Caddy из setup-root.sh'
  grep -q 'reverse_proxy 127\.0\.0\.1:8787$' /etc/caddy/Caddyfile || fail 'Ожидался AI-web на 127.0.0.1:8787'
  local ip
  ip=$(awk -F= '$1=="PUBLIC_IP" {print $2}' /etc/claude-web/hosts)
  python3 -c 'import ipaddress,sys; ipaddress.IPv4Address(sys.argv[1])' "$ip"
  if [[ -f $file && -f $flag ]] && cmp -s "$file" <(render_mobile "$ip") && grep -qxF "https://$ip:9443" "$flag"; then
    echo 'Мобильный вход уже включён'
    return
  fi
  [[ ! -e $file && ! -e $flag ]] || fail 'Сначала отключите прежнюю настройку командой off'
  [[ -z $(ss -H -ltn 'sport = :9443') ]] || fail 'Порт 9443 уже занят'
  if grep -qsE '^PORT=9443$' /etc/claude-web/sites/*.conf; then fail 'Порт 9443 зарезервирован для другого сайта'; fi
  local rules
  rules=$(ufw status)
  [[ $rules == 'Status: active'* ]] || fail 'UFW не активен'
  if grep -Eq '^9443([ /]|$)' <<< "$rules"; then fail 'В UFW уже есть правило для 9443'; fi
  if [[ $1 == migrate ]]; then
    # Maintenance mode requires a release staged in a root-only directory.
    local here
    here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
    [[ $here == /root/.ai-web-install.*/deploy ]] || fail 'Для обновления требуется пакет установки в закрытом каталоге root.'
    migrate_helpers "$here"
  fi
  local site
  for site in /etc/caddy/sites.d/site-*.caddy; do
    [[ -e "$site" ]] || continue
    grep -qF '__Host-cw' "$site" || fail 'Обновите claude-web-access и пересоздайте конфигурацию сайтов командой claude-web-access render для защиты cookie.'
  done
  # Do not expose the port until Caddy, the certificate and the backend agree on the listener.
  trap 'rm -f /etc/claude-web/mobile-origin /etc/caddy/sites.d/ai-web-mobile.caddy; close_port; systemctl reload caddy || true' EXIT
  render_mobile "$ip" > "$file"
  chmod 644 "$file"
  validate
  systemctl reload caddy
  printf 'https://%s:9443\n' "$ip" > "$flag"
  chmod 644 "$flag"
  curl -q -fsS --noproxy '*' --max-time 8 --connect-to "$ip:9443:127.0.0.1:9443" "https://$ip:9443/api/auth/status" |
    python3 -c 'import json,sys; sys.exit(0 if json.load(sys.stdin).get("mobile") is True else 1)' ||
    fail 'Проверка HTTPS не прошла. Проверьте сертификат и обновите AI-web.'
  ufw allow proto tcp from 0.0.0.0/0 to any port 9443 comment ai-web-mobile
  trap - EXIT
  echo 'В панели хостинга разрешите TCP 9443. Откройте в AI-web «Настройки → Устройства → Подключить телефон».'
}
if [[ ${BASH_SOURCE[0]} == "$0" ]]; then main "$@"; fi
