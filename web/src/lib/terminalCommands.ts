const SHELL_LANGS = new Set([
  'bash',
  'sh',
  'shell',
  'zsh',
  'console',
  'fish',
  'terminal',
  'shellsession',
  'bash-session',
  'zsh-session',
]);

const PROMPT_LANGS = new Set(['console', 'shellsession', 'bash-session', 'zsh-session']);

export function isShellLanguage(lang?: string): boolean {
  if (!lang) return false;
  return SHELL_LANGS.has(lang.trim().toLowerCase());
}

/**
 * Cleans a fenced shell code block into a runnable terminal command.
 * Strips leading `$ ` prompts in console/session blocks or when every command line starts with `$ `.
 */
export function extractTerminalCommand(code: string, lang?: string): string {
  const lines = code.replace(/\r\n?/g, '\n').split('\n');
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (!lines.length) return '';

  const nonEmptyNonComment = lines.filter((l) => {
    const t = l.trim();
    return t && !t.startsWith('#');
  });
  const isPromptLang = Boolean(lang && PROMPT_LANGS.has(lang.trim().toLowerCase()));
  const allDollarPrompt = nonEmptyNonComment.length > 0 && nonEmptyNonComment.every((l) => /^\s*\$\s+\S/.test(l));

  if (isPromptLang || allDollarPrompt) {
    const cleaned = lines.map((l) => l.replace(/^\s*\$\s+/, ''));
    return cleaned.join('\n').trim();
  }
  return lines.join('\n').trim();
}

/** Compact single-line title for a terminal launched from a command snippet. */
export function terminalCommandTitle(command: string, maxLen = 48): string {
  const lines = command.replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean);
  const first = lines.find((l) => !l.startsWith('#')) || lines[0] || '';
  const compact = first.replace(/\s+/g, ' ').trim();
  if (!compact) return 'Терминал';
  return compact.length > maxLen ? compact.slice(0, maxLen - 1) + '…' : compact;
}

// CSI sequences (\x1b[...m, cursor moves, etc.), OSC sequences (\x1b]...\x07 or ST), and single-char ESC codes.
const ANSI_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '').replace(/\r/g, '\n');
}

const PASSWORD_PROMPT_RE = /(?:^|[\s[\](])(?:password|passphrase|pin|passcode|otp|verification code|one-time password|парол[ья]|код подтверждения)\b[^:\n]{0,60}:\s*$/i;
const SUDO_PROMPT_RE = /\[sudo\][^\n]{0,60}:\s*$/i;
const CONFIRM_PROMPT_RE = /(?:continue connecting\s*\(yes\/no[^)\n]*\)\?\s*$|(?:\[[yYnN]\/[yYnN]\]|\([yYnN]\/[yYnN]\)|\[[дД]\/[нН]\]|\([дД]\/[нН]\))\s*[:?]?\s*$)/i;

/**
 * Inspects recent terminal output (plain or with ANSI codes) and detects whether
 * the active command appears to be waiting for a password or interactive confirmation.
 */
export function detectInteractivePrompt(rawOutput: string): 'password' | 'confirm' | null {
  const plain = stripAnsi(rawOutput);
  const lines = plain.split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  const tail = lines[lines.length - 1];
  if (SUDO_PROMPT_RE.test(tail) || PASSWORD_PROMPT_RE.test(tail)) return 'password';
  if (CONFIRM_PROMPT_RE.test(tail)) return 'confirm';
  return null;
}
