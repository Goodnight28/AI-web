#!/usr/bin/env bash
# Run on the Mac that holds the projects and MCP configuration.
set -euo pipefail

proxy=false
if [ "${1:-}" = --proxy ]; then
  proxy=true
  shift
fi

if [ "$#" -ne 2 ] || [[ "$1" == -* || "$2" != /* || "$2" == *:* ]]; then
  echo "Использование: bash deploy/connect-mac.sh [--proxy] <SSH-хост-AI-web> <абсолютный-путь-к-codex-mac.sock-на-сервере>" >&2
  exit 2
fi

proxy_port="${CODEX_MAC_PROXY_PORT:-17879}"
if "$proxy" && { [[ ! "$proxy_port" =~ ^[1-9][0-9]{0,4}$ ]] || [ "$proxy_port" -gt 65535 ]; }; then
  echo "CODEX_MAC_PROXY_PORT должен быть номером порта от 1 до 65535." >&2
  exit 2
fi
if "$proxy" && ! command -v python3 >/dev/null; then
  echo "Для режима --proxy нужен Python 3 на Mac." >&2
  exit 1
fi

codex_bin="${CODEX_MAC_BIN:-$(command -v codex || true)}"
if [ -z "$codex_bin" ]; then
  codex_bin=/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex
fi
if [ ! -x "$codex_bin" ]; then
  echo "Codex на Mac не найден. Укажите путь к нему в CODEX_MAC_BIN." >&2
  exit 1
fi

umask 077
dir="$(mktemp -d /tmp/ai-web-mac.XXXXXX)"
socket="$dir/codex.sock"
control="$dir/ssh.sock"
ssh_host="$1"
codex_pid=
proxy_pid=
cleanup() {
  if [ -n "$codex_pid" ]; then
    kill "$codex_pid" 2>/dev/null || true
    wait "$codex_pid" 2>/dev/null || true
  fi
  if [ -n "$proxy_pid" ]; then
    kill "$proxy_pid" 2>/dev/null || true
    wait "$proxy_pid" 2>/dev/null || true
  fi
  if [ -S "$control" ]; then
    ssh -S "$control" -O exit "$ssh_host" >/dev/null 2>&1 || true
  fi
  rm -f "$socket" "$dir/proxy-port"
  rmdir "$dir" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

ssh_args=(-NT -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -R "$2:$socket")
codex_args=(app-server --listen "unix://$socket")
if "$proxy"; then
  # Wait for both SSH forwards before starting the process that uses them.
  ssh "${ssh_args[@]}" -f -M -S "$control" -o ControlPersist=no -D "127.0.0.1:$proxy_port" "$ssh_host"
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  python3 "$script_dir/mac-connect-proxy.py" "$proxy_port" >"$dir/proxy-port" &
  proxy_pid=$!
  http_port=
  for ((i = 0; i < 50; i++)); do
    read -r http_port <"$dir/proxy-port" && break
    kill -0 "$proxy_pid" 2>/dev/null || break
    sleep 0.1
  done
  if [[ ! "$http_port" =~ ^[0-9]+$ ]]; then
    echo "Не удалось запустить HTTP-прокси для Codex." >&2
    exit 1
  fi
  proxy_url="http://127.0.0.1:$http_port"
  no_proxy_list="localhost,127.0.0.1,::1${no_proxy:+,$no_proxy}${NO_PROXY:+,$NO_PROXY}"
  HTTP_PROXY="$proxy_url" HTTPS_PROXY="$proxy_url" ALL_PROXY="$proxy_url" \
    http_proxy="$proxy_url" https_proxy="$proxy_url" all_proxy="$proxy_url" \
    NO_PROXY="$no_proxy_list" no_proxy="$no_proxy_list" \
    "$codex_bin" "${codex_args[@]}" &
else
  "$codex_bin" "${codex_args[@]}" &
fi
codex_pid=$!

for ((i = 0; i < 100; i++)); do
  [ -S "$socket" ] && break
  kill -0 "$codex_pid" 2>/dev/null || break
  sleep 0.1
done
if [ ! -S "$socket" ]; then
  echo "Codex на Mac не создал сокет." >&2
  exit 1
fi

if "$proxy"; then
  echo "Mac подключён. Запросы Codex идут через $ssh_host. Оставьте этот терминал открытым."
  while kill -0 "$codex_pid" 2>/dev/null; do
    if ! kill -0 "$proxy_pid" 2>/dev/null; then
      echo "HTTP-прокси для Codex завершился. Запустите подключение ещё раз." >&2
      exit 1
    fi
    if ! ssh -S "$control" -O check "$ssh_host" >/dev/null 2>&1; then
      echo "SSH-соединение с $ssh_host прервано. Запустите подключение ещё раз." >&2
      exit 1
    fi
    sleep 2
  done
  wait "$codex_pid"
else
  echo "Подключаем Mac к $ssh_host. Оставьте этот терминал открытым."
  ssh "${ssh_args[@]}" "$ssh_host"
fi
