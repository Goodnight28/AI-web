#!/usr/bin/env bash
# Add one existing public key for the Connect transport only. Run as root; key on stdin.
set -euo pipefail
service_user="${1:-dev}"
[[ $EUID -eq 0 && "$service_user" =~ ^[a-z_][a-z0-9_-]*$ ]] || { echo 'Нужны root и имя пользователя сервиса' >&2; exit 1; }
service_home="$(getent passwd "$service_user" | cut -d: -f6)"
[[ "$service_home" =~ ^/[a-zA-Z0-9/_-]+$ ]] || { echo 'Не найдена домашняя папка сервиса' >&2; exit 1; }
IFS= read -r public_key
[[ "$public_key" =~ ^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp[0-9]+)\ [A-Za-z0-9+/=]+(\ .*)?$ ]] || { echo 'Ожидается одна строка публичного SSH-ключа' >&2; exit 1; }
ssh-keygen -lf <(printf '%s\n' "$public_key") >/dev/null
ssh_directory="$service_home/.ssh"
keys_file="$ssh_directory/authorized_keys"
[[ ! -L "$ssh_directory" && ! -L "$keys_file" ]] || { echo 'Отказ: путь authorized_keys содержит символическую ссылку' >&2; exit 1; }
install -d -m 700 -o "$service_user" -g "$(id -gn "$service_user")" "$ssh_directory"
touch "$keys_file"
if ! grep -Fq -- "$(printf '%s\n' "$public_key" | cut -d' ' -f2)" "$keys_file"; then
  cp -p "$keys_file" "$keys_file.ai-web-backup-$(date +%Y%m%d%H%M%S)"
  printf '\nrestrict,command="%s/.local/bin/claude-web computer connect --stdio" %s\n' "$service_home" "$public_key" >> "$keys_file"
fi
chown "$service_user:$(id -gn "$service_user")" "$keys_file"
chmod 600 "$keys_file"
echo 'Ключ разрешён только для канала AI-web Connect (без shell, PTY и port forwarding).'
