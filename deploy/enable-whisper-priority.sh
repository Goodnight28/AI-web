#!/usr/bin/env bash
# Run once with sudo. Allow nice -20 without running speech recognition as root.
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo 'Запустите через sudo.' >&2; exit 1; }
VOICE_USER="${1:-${SUDO_USER:-}}"
[[ "$VOICE_USER" =~ ^[a-z_][a-z0-9_-]*$ ]] && [ "$VOICE_USER" != root ] || {
  echo 'Укажите обычного пользователя сервиса.' >&2; exit 1;
}
VOICE_UID="$(id -u "$VOICE_USER")"
[ "$VOICE_UID" -gt 0 ] || exit 1
VOICE_HOME="$(getent passwd "$VOICE_USER" | cut -d: -f6)"
[[ "$VOICE_HOME" = /* ]] && [ "$VOICE_HOME" != /root ] || exit 1
command -v prlimit > /dev/null

# User services cannot raise a hard limit beyond their user's systemd manager.
# This grants permission only: the server and chats keep their existing CPU priorities.
VOICE_DROPIN="/etc/systemd/system/user@$VOICE_UID.service.d"
install -d -m 755 "$VOICE_DROPIN"
cat > "$VOICE_DROPIN/claude-web-whisper-priority.conf" <<'UNIT'
[Service]
LimitNICE=40
UNIT
chmod 644 "$VOICE_DROPIN/claude-web-whisper-priority.conf"
systemctl daemon-reload

# systemd applies LimitNICE, then the PAM session of user@ (pam_limits) resets it to 0 at every boot,
# so the drop-in above alone does not survive a reboot. limits.d is what pam_limits reads.
cat > "/etc/security/limits.d/claude-web-whisper-priority.conf" <<LIMITS
$VOICE_USER - nice -20
LIMITS
chmod 644 /etc/security/limits.d/claude-web-whisper-priority.conf
if [ "$(runuser -l "$VOICE_USER" -c 'ulimit -e')" != 40 ]; then
  echo 'Предупреждение: после перезагрузки приоритет может не сохраниться (pam_limits не применил лимит).' >&2
fi

# Set an explicit limit for new servers, even if the live manager cached the old default.
# Write user-owned configuration as that user, including when a parent path is a symlink.
runuser -u "$VOICE_USER" -- sh -c '
  mkdir -p "$1/claude-web.service.d"
  printf "[Service]\nLimitNICE=40\n" > "$1/claude-web.service.d/whisper-priority.conf"
' sh "$VOICE_HOME/.config/systemd/user"

# Apply to the live manager too; restarting user@ would kill every chat and terminal.
VOICE_MANAGER_PID="$(systemctl show "user@$VOICE_UID.service" --property=MainPID --value)"
if [[ "$VOICE_MANAGER_PID" =~ ^[1-9][0-9]*$ ]]; then
  prlimit --pid "$VOICE_MANAGER_PID" --nice=40:40
  runuser -u "$VOICE_USER" -- env XDG_RUNTIME_DIR="/run/user/$VOICE_UID" systemctl --user daemon-reload
  echo 'Максимальный приоритет распознавания разрешён. Сервер перезапустится после завершения ответов.'
  # The replacement server inherits the new limit. Never restart it via systemctl.
  runuser -u "$VOICE_USER" -- env XDG_RUNTIME_DIR="/run/user/$VOICE_UID" "$VOICE_HOME/.local/bin/claude-web" restart
else
  echo 'Максимальный приоритет распознавания разрешён; применится при следующем запуске пользовательских сервисов.'
fi
