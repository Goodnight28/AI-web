#!/usr/bin/env bash
# Root part of the Claude Web setup. Safe to re-run.
#
#   sudo bash setup-root.sh 198.51.100.10 [more IPs or CIDRs...]
#
# What it does:
#   1. Writes the IP allowlist to /etc/claude-web/allowed-ips
#   2. Installs Caddy (official repo) and configures HTTPS for the server IP
#      with a Let's Encrypt IP certificate (falls back to a self-signed one)
#   3. Firewall (ufw): SSH open, 80 open (ACME challenge only), 443 only for the allowlist
#   4. Enables lingering for the app user so the user service survives logout/reboot
#   5. Installs /usr/local/sbin/claude-web-allow-ip for managing the allowlist later
#   6. Installs claude-web-access: site and Tailscale toggles for Claude Web (a sudoers rule for
#      the app user, an expiry timer, /etc/claude-web/{hosts,sites/}). Sites live in
#      /etc/caddy/sites.d/*.caddy; tailscaled no longer autostarts and is switched from Claude Web.
set -euo pipefail

APP_USER="${APP_USER:-dev}"
APP_PORT="${APP_PORT:-8787}"
SERVER_IP="${SERVER_IP:-$(ip -4 route get 1.1.1.1 | awk '{for(i=1;i<=NF;i++) if($i=="src") print $(i+1)}')}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ $EUID -ne 0 ]]; then
  echo "Запустите через sudo: sudo bash $0 <ваш IP> [ещё IP...]" >&2
  exit 1
fi
[[ $APP_USER =~ ^[a-z_][a-z0-9_-]*$ ]] && id "$APP_USER" >/dev/null || { echo 'Неверный пользователь AI-web' >&2; exit 1; }
if [[ $# -lt 1 ]]; then
  echo "Укажите хотя бы один IP, с которого будет доступ: sudo bash $0 198.51.100.10" >&2
  exit 1
fi

# Canonical form = what ufw stores: host bits zeroed, /32 and /128 dropped,
# netmask notation converted to a prefix, IPv6 compressed.
canon_ip() {
  python3 -c '
import ipaddress, sys
n = ipaddress.ip_network(sys.argv[1], strict=False)
print(n.network_address if n.prefixlen == n.max_prefixlen else n)' "$1" 2>/dev/null
}
IPS=()
for ip in "$@"; do
  c="$(canon_ip "$ip")" || { echo "Неверный IP/подсеть: $ip" >&2; exit 1; }
  IPS+=("$c")
done
set -- "${IPS[@]}"

if [[ -z ${SSH_PORT:-} ]]; then
  SSH_PORT="$(ss -tlnpH 2>/dev/null | awk '/sshd/ && !p {split($4,a,":"); p=a[length(a)]} END {print p}')"
  SSH_PORT="${SSH_PORT:-22}"
fi
[[ $SSH_PORT =~ ^[1-9][0-9]{0,4}$ ]] && (( SSH_PORT <= 65535 )) || { echo 'Неверный порт SSH' >&2; exit 1; }

cat <<EOF

Будет настроено:
  • сайт:          https://${SERVER_IP}  →  127.0.0.1:${APP_PORT} (сервис пользователя ${APP_USER})
  • доступ с IP:   $*
  • firewall ufw:  SSH ${SSH_PORT}/tcp открыт для всех (как сейчас),
                   80/tcp открыт (только для выпуска сертификата Let's Encrypt),
                   443/tcp — только для IP выше, 9443/tcp — при подключении телефона по QR
  • Caddy из официального репозитория, автозапуск сервиса claude-web после перезагрузки
  • переключатели сайтов и Tailscale для Claude Web (claude-web-access, правило sudo, таймер);
    Tailscale больше не запускается сам — только переключателем, и сейчас будет выключен

EOF
if [[ "${YES:-}" != "1" ]]; then
  read -r -p "Продолжить? [y/N] " ans
  [[ "$ans" =~ ^[YyДд] ]] || { echo "Отменено."; exit 1; }
fi

# ---------- 1. allowlist ----------
install -d -m 755 /etc/claude-web
{
  echo "# IP/подсети с доступом к Claude Web. Редактируйте через claude-web-allow-ip."
  for ip in "$@"; do echo "$ip"; done
} > /etc/claude-web/allowed-ips
chmod 644 /etc/claude-web/allowed-ips
install -m 755 "$HERE/claude-web-allow-ip" /usr/local/sbin/claude-web-allow-ip
install -m 755 "$HERE/mobile-access.sh" /usr/local/sbin/claude-web-mobile

# ---------- 1b. access toggles (claude-web-access) ----------
install -m 755 "$HERE/claude-web-access" /usr/local/sbin/claude-web-access
install -d -m 755 /etc/claude-web/sites
TS_HOST=""
if systemctl is-active --quiet tailscaled; then
  TS_HOST="$(tailscale status --json 2>/dev/null | python3 -c 'import json, sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))' 2>/dev/null || true)"
fi
# tailscaled is stopped while its toggle is off: keep the name learned on an earlier run.
[[ -n $TS_HOST ]] || TS_HOST="$(sed -n 's/^TAILSCALE_HOST=//p' /etc/claude-web/hosts 2>/dev/null | tail -n 1 || true)"
{
  echo "PUBLIC_IP=${SERVER_IP}"
  if [[ -n $TS_HOST ]]; then echo "TAILSCALE_HOST=${TS_HOST}"; fi
} > /etc/claude-web/hosts
chmod 644 /etc/claude-web/hosts
# Files with a dot in /etc/sudoers.d are ignored by sudo, so the draft is inert until validated.
sed "s/@APP_USER@/${APP_USER}/" "$HERE/claude-web-access.sudoers" > /etc/sudoers.d/.claude-web-access.new
if ! visudo -cf /etc/sudoers.d/.claude-web-access.new >/dev/null; then
  rm -f /etc/sudoers.d/.claude-web-access.new
  echo "✖ Правило sudo для claude-web-access не прошло проверку visudo." >&2
  exit 1
fi
install -m 440 /etc/sudoers.d/.claude-web-access.new /etc/sudoers.d/claude-web-access
rm -f /etc/sudoers.d/.claude-web-access.new
install -m 644 "$HERE/claude-web-access.service" "$HERE/claude-web-access.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now claude-web-access.timer >/dev/null 2>&1
if systemctl cat tailscaled >/dev/null 2>&1; then
  # Caddy gets *.ts.net certificates from tailscaled, which serves them only to permitted users.
  sed -i '/^TS_PERMIT_CERT_UID=/d' /etc/default/tailscaled
  echo 'TS_PERMIT_CERT_UID=caddy' >> /etc/default/tailscaled
  # From now on started only by the Tailscale toggle in Claude Web.
  systemctl disable tailscaled >/dev/null 2>&1
fi

# ---------- 2. Caddy ----------
if ! command -v caddy >/dev/null 2>&1; then
  echo "→ Устанавливаю Caddy…"
  apt-get update -qq
  apt-get -o DPkg::Lock::Timeout=180 install -y -qq debian-keyring debian-archive-keyring apt-transport-https curl gnupg >/dev/null
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq
  apt-get -o DPkg::Lock::Timeout=180 install -y -qq caddy >/dev/null
fi
caddy version

TLS_MODE="${TLS_MODE:-acme}"
write_caddyfile() {
  local tls_block
  if [[ "$1" == "acme" ]]; then
    tls_block=$'\ttls {\n\t\tissuer acme {\n\t\t\tprofile shortlived\n\t\t\tdisable_tlsalpn_challenge\n\t\t}\n\t}'
  else
    tls_block=$'\ttls internal'
  fi
  [[ -f /etc/caddy/Caddyfile && ! -f /etc/caddy/Caddyfile.orig ]] && cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.orig
  install -d -m 755 /etc/caddy/sites.d
  cat > /etc/caddy/Caddyfile.new <<EOF
# Managed by claude-web/deploy/setup-root.sh
{
	admin localhost:2019
	default_sni ${SERVER_IP}
}

# Every site on this IP imports this: Caddy refuses two TLS policies for one hostname.
(server_tls) {
${tls_block}
}

# Port 80 exists only so Let's Encrypt can validate the IP (HTTP-01).
# Caddy answers the challenge before this handler; everything else gets 404.
http://${SERVER_IP} {
	respond 404
}

https://${SERVER_IP} {
	import server_tls

	# Second layer behind the firewall: drop anyone not on the allowlist.
	import /etc/claude-web/caddy-allow.conf
	abort @denied

	header {
		Strict-Transport-Security "max-age=31536000"
		-Server
	}
	reverse_proxy 127.0.0.1:${APP_PORT}
	log {
		output file /var/log/caddy/claude-web.log {
			roll_size 20MiB
			roll_keep 5
		}
	}
}

# Sites switched on and off with claude-web-access (same IP, other ports).
import /etc/caddy/sites.d/*.caddy
EOF
}
start_caddy() {
  install -d -o caddy -g caddy -m 755 /var/log/caddy
  # Earlier runs may have left root-owned log files behind; fix before validating.
  chown -R caddy:caddy /var/log/caddy
  # Validate as the service user: validation opens the log file, and a root-owned
  # log file would stop the real service from starting.
  chmod 644 /etc/caddy/Caddyfile.new
  if ! runuser -u caddy -- env HOME=/var/lib/caddy caddy validate --config /etc/caddy/Caddyfile.new --adapter caddyfile >/dev/null; then
    echo "✖ Новая конфигурация Caddy не прошла проверку, рабочая не тронута." >&2
    exit 1
  fi
  if [[ -n ${CADDY_CONFIG_RECEIPT:-} ]]; then
    install -m 600 /etc/caddy/Caddyfile.new "$CADDY_CONFIG_RECEIPT.new"
    mv -f "$CADDY_CONFIG_RECEIPT.new" "$CADDY_CONFIG_RECEIPT"
  fi
  mv /etc/caddy/Caddyfile.new /etc/caddy/Caddyfile
  chown -R caddy:caddy /var/log/caddy
  systemctl enable caddy >/dev/null 2>&1
  systemctl restart caddy
  sleep 2
  if ! systemctl is-active --quiet caddy; then
    echo "✖ Caddy не запустился:" >&2
    journalctl -u caddy -n 20 --no-pager | grep -iE "error|fail" | tail -5 >&2 || true
    exit 1
  fi
}

# ---------- 3. firewall ----------
echo "→ Настраиваю ufw…"
ufw allow "${SSH_PORT}/tcp" comment 'SSH' >/dev/null
ufw allow 80/tcp comment 'claude-web ACME HTTP-01' >/dev/null
for ip in "$@"; do
  ufw allow from "$ip" to any port 443 proto tcp comment 'claude-web' >/dev/null
done
# Drop 443 rules for IPs that are no longer in the list (re-runs with a new list).
for src in $(ufw status | awk '/^443\/tcp/ && /ALLOW/ && /claude-web/ {print $3}'); do
  printf '%s\n' "$@" | grep -qxF "$src" || ufw delete allow from "$src" to any port 443 proto tcp >/dev/null || true
done
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw --force enable >/dev/null
ufw status numbered

# ---------- Caddy config (after the firewall, so the ACME challenge on :80 can get in) ----------
/usr/local/sbin/claude-web-allow-ip render
/usr/local/sbin/claude-web-access render --no-reload
write_caddyfile "$TLS_MODE"
start_caddy

# ---------- 4. keep the user service running ----------
loginctl enable-linger "$APP_USER"

# ---------- 5. wait for the certificate ----------
if [[ "$TLS_MODE" == "acme" ]]; then
  echo "→ Жду сертификат Let's Encrypt для ${SERVER_IP} (до 90 секунд)…"
  ok=0
  for _ in $(seq 1 30); do
    if python3 - "$SERVER_IP" 2>/dev/null <<'PY'
import socket, ssl, sys
with socket.create_connection(('127.0.0.1', 443), timeout=5) as conn:
    with ssl.create_default_context().wrap_socket(conn, server_hostname=sys.argv[1]) as tls:
        issuer = dict(pair for entry in tls.getpeercert()['issuer'] for pair in entry)
        sys.exit(0 if issuer.get('organizationName') == "Let's Encrypt" else 1)
PY
    then
      ok=1; break
    fi
    sleep 3
  done
  if [[ $ok == 1 ]]; then
    echo "✔ Сертификат Let's Encrypt получен."
  else
    echo "⚠ Let's Encrypt не выдал сертификат на IP. Последние сообщения Caddy:"
    journalctl -u caddy --since "-3 min" --no-pager | grep -iE "acme|error|fail" | tail -5 || true
    if [[ ${REQUIRE_PUBLIC_TLS:-0} == 1 ]]; then
      echo "Не удалось подтвердить доверенный HTTPS. Проверьте доступность порта 80 в панели VPS и повторите установку." >&2
      exit 75
    fi
    echo "→ Переключаюсь на собственный сертификат Caddy (браузер один раз покажет предупреждение)."
    echo "  Повторить попытку с Let's Encrypt позже: sudo bash $0 $*"
    write_caddyfile internal
    start_caddy
  fi
fi

# Everything without a valid toggle goes off: stale ufw rules, and tailscaled on first install.
/usr/local/sbin/claude-web-access expire || echo "⚠ claude-web-access expire завершился с ошибкой — проверьте: sudo claude-web-access status"

cat <<EOF

Готово. Откройте https://${SERVER_IP}
Управление доступом:  sudo claude-web-allow-ip list | add <IP> | remove <IP>
Сайты и Tailscale:    кнопка рядом с «Claude Web» в меню · sudo claude-web-access status
EOF
