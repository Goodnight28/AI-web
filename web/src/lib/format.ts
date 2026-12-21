import type { Bootstrap, Engine, ModelInfo, PermissionMode } from './types';

const rtf = new Intl.RelativeTimeFormat('ru', { numeric: 'auto' });

export function relTime(ms: number): string {
  const diff = (ms - Date.now()) / 1000;
  const abs = Math.abs(diff);
  if (abs < 45) return 'только что';
  if (abs < 3600) return rtf.format(Math.round(diff / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(diff / 3600), 'hour');
  if (abs < 86400 * 7) return rtf.format(Math.round(diff / 86400), 'day');
  return new Date(ms).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: abs > 86400 * 300 ? 'numeric' : undefined });
}

export function fmtDateTime(ms: number): string {
  return new Date(ms).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

export function fmtTime(ms: number): string {
  return new Date(ms).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

export function compact(n: number): string {
  if (!Number.isFinite(n)) return '—';
  const a = Math.abs(n);
  if (a < 1000) return String(Math.round(n));
  if (a < 1e6) return `${(n / 1e3).toFixed(a < 1e4 ? 1 : 0).replace('.0', '')}K`;
  if (a < 1e9) return `${(n / 1e6).toFixed(a < 1e7 ? 2 : 1).replace(/\.?0+$/, '')}M`;
  return `${(n / 1e9).toFixed(2).replace(/\.?0+$/, '')}B`;
}

export function money(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  if (n === 0) return '$0';
  if (n < 0.01) return '<$0.01';
  if (n < 100) return `$${n.toFixed(2)}`;
  return `$${Math.round(n).toLocaleString('en-US')}`;
}

/** 1536 → "1.5 КБ"; binary units, as free -h and df -h show them */
export function bytes(n: number): string {
  if (!Number.isFinite(n)) return '—';
  const units = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  let i = 0;
  while (Math.abs(n) >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${i && Math.abs(n) < 10 ? n.toFixed(1).replace('.0', '') : Math.round(n)} ${units[i]}`;
}

/** seconds → "3 дн. 4 ч" / "5 ч 12 мин" / "7 мин" */
export function duration(sec: number): string {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d) return `${d} дн.${h ? ` ${h} ч` : ''}`;
  if (h) return `${h} ч${m ? ` ${m} мин` : ''}`;
  return `${m} мин`;
}

export function totalTokens(u: { input: number; output: number; cacheRead: number; cacheWrite: number }): number {
  return u.input + u.output + u.cacheRead + u.cacheWrite;
}

export function shortPath(p: string | null | undefined, home?: string): string {
  if (!p) return '—';
  if (home && (p === home || p.startsWith(home + '/'))) return '~' + p.slice(home.length);
  return p;
}

/** plural(3, 'чат', 'чата', 'чатов') → "3 чата" */
export function plural(n: number, one: string, few: string, many: string) {
  const m10 = n % 10;
  const m100 = n % 100;
  const w = m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many;
  return `${n} ${w}`;
}

export function baseName(p: string | null | undefined): string {
  if (!p) return '—';
  const parts = p.split('/').filter(Boolean);
  return parts[parts.length - 1] || '/';
}

export function codexModelLabel(slug: string | undefined, displayName?: string): string {
  if (!slug) return displayName?.trim() || '';
  const clean = slug.trim().replace(/-\d{4}-\d{2}-\d{2}$/, '');
  const gpt = /^gpt-(\d+)(?:\.(\d+))?(?:-([a-z][a-z0-9-]*))?$/i.exec(clean);
  if (gpt) {
    const [, major, minor, tail] = gpt;
    const ver = minor !== undefined ? `${major}.${minor}` : tail && Number(major) >= 6 ? `${major}.0` : major;
    if (!tail) return `GPT-${ver}`;
    const words = tail
      .split('-')
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
      .join(' ');
    return `GPT-${ver} ${words}`;
  }
  const name = displayName?.trim();
  if (name) {
    if (!/\d/.test(name)) {
      const ver = /(?:^|[-_])v?(\d+(?:\.\d+)?)(?:$|[-_])/i.exec(clean)?.[1];
      if (ver) return `${name} ${ver}`;
    }
    return name;
  }
  return slug;
}

export function modelLabel(model: string | undefined): string {
  if (!model) return '';
  const m = /claude-(opus|sonnet|haiku|fable)-(\d+)-(\d+)/.exec(model);
  if (m) return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}.${m[3]}`;
  const clean = model.trim().replace(/-\d{4}-\d{2}-\d{2}$/, '');
  if (/^gpt-\d+/i.test(clean)) return codexModelLabel(model);
  return model.replace(/^claude-/, '');
}

/** Claude 5 models have a 1M window; earlier generations 200K (unless the [1m] variant). */
/** Engine of a chat: `engine` is absent for Claude (older servers, older chats). */
export function chatEngine(c?: { engine?: Engine | null; settings?: { engine?: Engine | null } } | null): Engine {
  const e = c?.engine ?? c?.settings?.engine;
  return e === 'codex' || e === 'gemini' ? e : 'claude';
}

export const ENGINE_NAMES: Record<Engine, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };

/** Models, modes and effort levels the given engine offers; Codex ones are absent on a server without Codex. */
export function engineData(boot: Bootstrap | null | undefined, engine: Engine): { models: ModelInfo[]; modes: PermissionMode[] } {
  if (engine === 'codex') return { models: boot?.codex?.models ?? NO_MODELS, modes: boot?.codex?.modes ?? NO_MODES };
  if (engine === 'gemini') return { models: boot?.gemini?.models ?? NO_MODELS, modes: boot?.gemini?.modes ?? NO_MODES };
  return { models: boot?.models ?? NO_MODELS, modes: boot?.modes ?? NO_MODES };
}
const NO_MODELS: ModelInfo[] = [];
const NO_MODES: PermissionMode[] = [];

export function contextWindow(model: string | undefined): number {
  if (!model) return 1_000_000;
  if (/\[1m\]/i.test(model)) return 1_000_000;
  if (/^haiku$/i.test(model)) return 200_000;
  const m = /claude-(?:opus|sonnet|haiku|fable)-(\d+)/i.exec(model) || /claude-\d/i.exec(model);
  if (m) return m[1] && Number(m[1]) >= 5 ? 1_000_000 : 200_000;
  return 1_000_000;
}

export function uuid(): string {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export const EFFORT_LABELS: Record<string, string> = {
  none: 'Без усилия',
  minimal: 'Минимальное',
  low: 'Низкое',
  medium: 'Среднее',
  high: 'Высокое',
  xhigh: 'Очень высокое',
  extra: 'Очень высокое',
  max: 'Максимальное',
  ultra: 'Ультра',
  persistent: 'Непрерывное',
};

export const MODE_LABELS: Record<string, { label: string; hint: string }> = {
  bypassPermissions: { label: 'Полный доступ', hint: 'Всё без подтверждений' },
  default: { label: 'Спрашивать', hint: 'Подтверждать каждое действие' },
  acceptEdits: { label: 'Правки без вопросов', hint: 'Файлы — сразу, команды — с подтверждением' },
  plan: { label: 'Режим плана', hint: 'Только исследовать и предложить план' },
  auto: { label: 'Авто', hint: 'Классификатор решает, что можно без вопроса' },
  dontAsk: { label: 'Не спрашивать', hint: 'Запрещать всё, что требует подтверждения' },
};
