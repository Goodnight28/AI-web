#!/usr/bin/env bash
# One-time migration / manual updater for an existing AI-web VPS installation.
# Runs as the AI-web service user (no root needed), preserves all user config/data/chats,
# installs the latest release from GitHub Releases, and triggers a graceful restart.
#
# Usage:
#   curl -fsSL https://github.com/Goodnight28/AI-web/releases/latest/download/update-vps.sh | bash
set -Eeuo pipefail

REPO="${AI_WEB_GITHUB_REPO:-Goodnight28/AI-web}"
FEED_URL="${AI_WEB_UPDATE_FEED_URL:-https://github.com/${REPO}/releases/latest/download/vps-update.json}"
APP_DIR="${AI_WEB_DIR:-$HOME/Projects/My/claude-web}"
DATA_DIR="${CLAUDE_WEB_DATA_DIR:-$HOME/.local/share/claude-web}"
NODE_BIN="${AI_WEB_NODE_BIN:-$(command -v node || echo "$HOME/.local/bin/node")}"
NPM_BIN="${AI_WEB_NPM_BIN:-$(command -v npm || echo "$HOME/.local/bin/npm")}"

fail() { printf '✖ %s\n' "$*" >&2; exit 1; }
info() { printf '→ %s\n' "$*"; }

[[ -x "$NODE_BIN" ]] || fail "Node.js не найден ($NODE_BIN)."
[[ -x "$NPM_BIN" ]] || fail "npm не найден ($NPM_BIN)."

if [[ ! -d "$APP_DIR/server" ]]; then
  fail "Установка AI-web не найдена в $APP_DIR. Укажите путь через AI_WEB_DIR=/путь/к/AI-web."
fi

if [[ -d "$APP_DIR/.git" && "${AI_WEB_ALLOW_GIT_OVERWRITE:-0}" != "1" ]]; then
  fail "В $APP_DIR обнаружен Git-репозиторий (.git). Чтобы не затереть локальные правки, обновите через git pull или запустите с AI_WEB_ALLOW_GIT_OVERWRITE=1."
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ai-web-update.XXXXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

info "Загружаю манифест обновления из $FEED_URL…"
curl -fsSL --retry 3 --max-time 30 "$FEED_URL" -o "$TMP_DIR/vps-update.json"

readarray -t META < <("$NODE_BIN" -e '
const fs = require("node:fs");
const raw = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const r = raw.release || raw;
if (!r || typeof r.version !== "string" || typeof r.url !== "string" || !/^[a-f0-9]{64}$/.test(r.sha256 || "")) {
  throw new Error("Некорректный формат vps-update.json");
}
const u = new URL(r.url);
if (u.protocol !== "https:") throw new Error("Разрешён только HTTPS для загрузки обновления");
console.log(r.version);
console.log(r.url);
console.log(r.sha256);
console.log(String(r.size || 0));
' "$TMP_DIR/vps-update.json")

VERSION="${META[0]}"
ARCHIVE_URL="${META[1]}"
EXPECTED_SHA="${META[2]}"
EXPECTED_SIZE="${META[3]}"

OLD_VERSION=""
if [[ -f "$APP_DIR/server/version.json" ]]; then
  OLD_VERSION="$("$NODE_BIN" -e 'try{console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).version||"")}catch{}' "$APP_DIR/server/version.json")"
fi

info "Скачиваю AI-web v${VERSION}…"
curl -fsSL --retry 3 --max-time 180 "$ARCHIVE_URL" -o "$TMP_DIR/vps-release.tar.gz"

ACTUAL_SHA="$(sha256sum "$TMP_DIR/vps-release.tar.gz" | awk '{print $1}')"
[[ "$ACTUAL_SHA" == "$EXPECTED_SHA" ]] || fail "Контрольная сумма архива не совпадает (ожидалась $EXPECTED_SHA, получена $ACTUAL_SHA)."
if [[ "$EXPECTED_SIZE" -gt 0 ]]; then
  ACTUAL_SIZE="$(wc -c < "$TMP_DIR/vps-release.tar.gz" | tr -d ' ')"
  [[ "$ACTUAL_SIZE" == "$EXPECTED_SIZE" ]] || fail "Размер архива не совпадает."
fi

mkdir -p "$TMP_DIR/extracted"
tar -xzf "$TMP_DIR/vps-release.tar.gz" -C "$TMP_DIR/extracted"
[[ -f "$TMP_DIR/extracted/server/src/index.ts" && -f "$TMP_DIR/extracted/web/dist/index.html" ]] || fail "В архиве отсутствуют файлы сервера или веба."

# Preserve desktop downloads directory if present
if [[ -d "$APP_DIR/web/dist/downloads" ]]; then
  cp -a "$APP_DIR/web/dist/downloads" "$TMP_DIR/extracted/web/dist/downloads"
fi

# Reuse node_modules when package-lock.json has not changed; otherwise run clean npm ci
LOCK_OLD="$(sha256sum "$APP_DIR/server/package-lock.json" 2>/dev/null | awk '{print $1}' || true)"
LOCK_NEW="$(sha256sum "$TMP_DIR/extracted/server/package-lock.json" | awk '{print $1}')"
if [[ -n "$LOCK_OLD" && "$LOCK_OLD" == "$LOCK_NEW" && -d "$APP_DIR/server/node_modules" ]]; then
  info "Зависимости сервера не изменились — копирую node_modules…"
  cp -a "$APP_DIR/server/node_modules" "$TMP_DIR/extracted/server/node_modules"
else
  info "Устанавливаю зависимости сервера (npm ci --omit=dev)…"
  "$NPM_BIN" --prefix "$TMP_DIR/extracted/server" ci --omit=dev --no-audit --no-fund
fi

# Pre-flight check on staged entry point
"$NODE_BIN" --check "$TMP_DIR/extracted/server/src/index.ts" || fail "Проверка новой версии сервера завершилась ошибкой."

# Backup current copy (keep only the latest backup)
BACKUP_ROOT="$DATA_DIR/updates/backups"
mkdir -p "$BACKUP_ROOT"
BACKUP_DIR="$BACKUP_ROOT/backup-${OLD_VERSION:-prev}-$(date +%s)"
mkdir -p "$BACKUP_DIR"

info "Применяю обновление v${VERSION} (резервная копия: $BACKUP_DIR)…"
[[ -d "$APP_DIR/server" ]] && mv "$APP_DIR/server" "$BACKUP_DIR/server"
mkdir -p "$APP_DIR/web"
[[ -d "$APP_DIR/web/dist" ]] && mv "$APP_DIR/web/dist" "$BACKUP_DIR/web-dist"
[[ -d "$APP_DIR/deploy" ]] && mv "$APP_DIR/deploy" "$BACKUP_DIR/deploy"

mv "$TMP_DIR/extracted/server" "$APP_DIR/server"
mv "$TMP_DIR/extracted/web/dist" "$APP_DIR/web/dist"
mv "$TMP_DIR/extracted/deploy" "$APP_DIR/deploy"

# Keep only the latest backup directory to avoid filling disk
find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d ! -path "$BACKUP_DIR" -exec rm -rf {} + 2>/dev/null || true

# Update CLI wrapper if present
if [[ -f "$APP_DIR/deploy/claude-web" ]]; then
  mkdir -p "$HOME/.local/bin"
  install -m 755 "$APP_DIR/deploy/claude-web" "$HOME/.local/bin/claude-web"
fi

# Record pending "What's new" receipt so the web UI shows release notes after restart
"$NODE_BIN" -e '
const fs = require("node:fs");
const path = require("node:path");
const stateFile = path.join(process.argv[1], "state.json");
const manifest = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const r = manifest.release || manifest;
const oldVersion = process.argv[3] || "";
const backupDir = process.argv[4] || "";
let state = {};
try { state = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch {}
const prevHistory = Array.isArray(state.updates?.history) ? state.updates.history : [];
const incoming = Array.isArray(r.history) && r.history.length ? r.history : [{
  version: r.version,
  commit: r.commit || "",
  publishedAt: r.publishedAt || new Date().toISOString(),
  summary: r.summary || "",
  notes: r.notes || "",
}];
const byVer = new Map();
for (const item of [...incoming, ...prevHistory]) {
  if (item && item.version && !byVer.has(item.version)) byVer.set(item.version, item);
}
const history = [...byVer.values()].slice(0, 20);
state.updates = {
  ...(state.updates || {}),
  previousVersion: oldVersion || undefined,
  installedVersion: r.version,
  installedAt: Date.now(),
  backupDir,
  verified: false,
  telegramNotifiedVersion: state.updates?.telegramNotifiedVersion,
  pendingWhatsNew: {
    fromVersion: oldVersion || undefined,
    toVersion: r.version,
    installedAt: Date.now(),
    seen: false,
    releases: incoming.slice(0, 5),
  },
  history,
};
fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
const tmp = stateFile + "." + process.pid + ".tmp";
fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
fs.renameSync(tmp, stateFile);
' "$DATA_DIR" "$TMP_DIR/vps-update.json" "$OLD_VERSION" "$BACKUP_DIR"

info "Планирую мягкий перезапуск сервиса claude-web…"
if [[ -x "$HOME/.local/bin/claude-web" ]]; then
  "$HOME/.local/bin/claude-web" restart || true
else
  "$NODE_BIN" "$APP_DIR/server/src/cli.ts" restart || true
fi

printf '✔ AI-web обновлён до v%s. После перезапуска в веб-интерфейсе появится «Что нового».\n' "$VERSION"
