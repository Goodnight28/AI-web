import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = os.homedir();

export const CONFIG_DIR = process.env.CLAUDE_WEB_CONFIG_DIR || path.join(HOME, '.config', 'claude-web');
export const DATA_DIR = process.env.CLAUDE_WEB_DATA_DIR || path.join(HOME, '.local', 'share', 'claude-web');
export const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
export const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
export const CLAUDE_JSON = process.env.CLAUDE_CONFIG_DIR
  ? path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json')
  : path.join(HOME, '.claude.json');
/** Own CODEX_HOME for the Codex engine: its auth and sessions stay apart from the user's ~/.codex. */
export const CODEX_HOME_DIR = path.join(DATA_DIR, 'codex-home');
export const CODEX_MAC_SOCKET = path.join(DATA_DIR, 'codex-mac.sock');
export const WEB_DIST = path.resolve(import.meta.dirname, '..', '..', 'web', 'dist');

export const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
export const AUTH_FILE = path.join(CONFIG_DIR, 'auth.json');
export const STATE_FILE = path.join(DATA_DIR, 'state.json');
export const INDEX_CACHE_FILE = path.join(DATA_DIR, 'index-cache.json');
/** Presence of this file blocks every login until `claude-web unlock`. */
export const LOCK_FILE = path.join(DATA_DIR, 'login-lock.json');
/** Sessions created before the timestamp in this file are invalid. */
export const REVOKE_FILE = path.join(DATA_DIR, 'revoke-before');
/** `claude-web schedule` talks to the running server here; the 0700 data dir keeps it to this user. */
export const CONTROL_SOCKET = path.join(DATA_DIR, 'control.sock');

export interface TelegramBinding {
  botToken: string;
  chatId: string;
  username?: string;
}

export interface Config {
  host: string;
  port: number;
  /** Origins the browser is allowed to use, e.g. "https://203.0.113.10". */
  publicOrigins: string[];
  /** Root-owned list of allowed client IPs (one per line, CIDR allowed). */
  ipAllowlistFile: string;
  /** Present only while the separate, root-managed PWA listener is enabled. */
  mobileOriginFile: string;
  /** Only for local development: skip the app-level IP allowlist. */
  disableIpAllowlist: boolean;
  session: { absoluteHours: number; idleHours: number };
  telegram: TelegramBinding;
  /** Separate bot for chat notifications and replies (`claude-web chatbot`). */
  chatBot: TelegramBinding;
  claudePath: string;
  /** Codex CLI managed by deploy/install-codex.sh; the default installation updates automatically. */
  codexPath: string;
  /** Default working directory on the Mac connected via the private reverse SSH socket. */
  codexMac?: { cwd: string };
  geminiPath: string;
  maxRunners: number;
  runnerIdleMinutes: number;
  /** Directories offered as working directories for new chats. */
  projectRoots: string[];
  /** Site and Tailscale toggles (deploy/claude-web-access); paths are overridable for test instances. */
  access: {
    registryDir: string;
    hostsFile: string;
    stateDir: string;
    tailscaleNet: string;
    tailscaleBin: string;
    /** Command prefix; `on|off <id>` is appended. */
    helper: string[];
  };
  /** Automatic VPS updates from GitHub Releases (or a custom signed feed). */
  updates: {
    autoUpdate: boolean;
    feedUrl: string;
    checkIntervalMinutes: number;
    allowGitCheckoutUpdate: boolean;
  };
}

export const DEFAULT_UPDATE_FEED_URL = 'https://github.com/Goodnight28/AI-web/releases/latest/download/vps-update.json';

export const DEFAULT_CONFIG: Config = {
  host: '127.0.0.1',
  port: 8787,
  publicOrigins: [],
  ipAllowlistFile: '/etc/claude-web/allowed-ips',
  mobileOriginFile: '/etc/claude-web/mobile-origin',
  disableIpAllowlist: false,
  session: { absoluteHours: 168, idleHours: 24 },
  telegram: { botToken: '', chatId: '' },
  chatBot: { botToken: '', chatId: '' },
  claudePath: path.join(HOME, '.local', 'bin', 'claude'),
  codexPath: path.join(DATA_DIR, 'codex', 'bin', 'codex'),
  geminiPath: path.join(HOME, '.local', 'bin', 'agy'),
  maxRunners: 8,
  runnerIdleMinutes: 30,
  projectRoots: [path.join(HOME, 'Projects')],
  access: {
    registryDir: '/etc/claude-web/sites',
    hostsFile: '/etc/claude-web/hosts',
    stateDir: '/run/claude-web/access',
    tailscaleNet: '/sys/class/net/tailscale0',
    tailscaleBin: '/usr/sbin/tailscaled',
    helper: ['sudo', '-n', '/usr/local/sbin/claude-web-access'],
  },
  updates: {
    autoUpdate: true,
    feedUrl: DEFAULT_UPDATE_FEED_URL,
    checkIntervalMinutes: 15,
    allowGitCheckoutUpdate: false,
  },
};

export function ensureDirs() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

/** Atomic write with owner-only permissions. */
export function writeJsonSync(file: string, data: unknown) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export async function writeJson(file: string, data: unknown) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
  await fs.promises.rename(tmp, file);
}

export function loadConfig(): Config {
  const raw = readJson<Partial<Config>>(CONFIG_FILE, {});
  return {
    ...DEFAULT_CONFIG,
    ...raw,
    session: { ...DEFAULT_CONFIG.session, ...raw.session },
    telegram: { ...DEFAULT_CONFIG.telegram, ...raw.telegram },
    chatBot: { ...DEFAULT_CONFIG.chatBot, ...raw.chatBot },
    access: { ...DEFAULT_CONFIG.access, ...raw.access },
    updates: { ...DEFAULT_CONFIG.updates, ...raw.updates },
  };
}

export function saveConfig(cfg: Config) {
  ensureDirs();
  writeJsonSync(CONFIG_FILE, cfg);
}

export function checkTelegramRole(cfg: Config, key: 'telegram' | 'chatBot', token: string) {
  const other = key === 'telegram' ? cfg.chatBot : cfg.telegram;
  if (token && token.split(':')[0] === other.botToken.split(':')[0]) {
    throw new Error('Для чатов и уведомлений безопасности нужны два разных бота.');
  }
}

/** Re-read after pairing so changes to other settings during the handshake survive. */
export function saveTelegramBinding(key: 'telegram' | 'chatBot', binding: TelegramBinding): Config {
  const cfg = loadConfig();
  checkTelegramRole(cfg, key, binding.botToken);
  cfg[key] = binding;
  saveConfig(cfg);
  return cfg;
}

/** Re-reads a file only when its mtime changes. */
export function cachedFile<T>(file: string, parse: (text: string) => T, fallback: T): () => T {
  let mtime = -1;
  let value = fallback;
  return () => {
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      mtime = -1;
      value = fallback;
      return value;
    }
    if (st.mtimeMs !== mtime) {
      try {
        value = parse(fs.readFileSync(file, 'utf8'));
      } catch {
        value = fallback;
      }
      mtime = st.mtimeMs;
    }
    return value;
  };
}
