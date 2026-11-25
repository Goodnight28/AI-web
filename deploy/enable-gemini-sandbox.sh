#!/usr/bin/env bash
# Allow Antigravity to create namespaces for its own terminal sandbox on Ubuntu.
set -euo pipefail
if [[ $EUID -ne 0 || $# -ne 1 ]]; then
  echo "Запустите через sudo и укажите путь к agy: sudo bash $0 /opt/antigravity/agy" >&2
  exit 1
fi
bin=$(realpath -e -- "$1")
[[ "$bin" =~ ^/[a-zA-Z0-9_./-]+$ && -f "$bin" && -x "$bin" ]] || exit 1

# The service user must not be able to replace the executable AppArmor trusts.
entry=$bin
while :; do
  read -r owner mode < <(stat -c '%u %a' -- "$entry")
  if [[ $owner != 0 ]] || (( (8#$mode & 8#22) != 0 )); then
    echo 'agy и каталоги в его пути должны принадлежать root и быть закрыты для записи другими пользователями.' >&2
    exit 1
  fi
  [[ $entry == / ]] && break
  entry=$(dirname -- "$entry")
done

draft=$(mktemp)
trap 'rm -f -- "$draft"' EXIT
cat >"$draft" <<PROFILE
abi <abi/4.0>,
include <tunables/global>
profile ai-web-antigravity "$bin" flags=(unconfined) {
  userns,
}
PROFILE
apparmor_parser -r "$draft"
install -o root -g root -m 0644 "$draft" /etc/apparmor.d/ai-web-antigravity
