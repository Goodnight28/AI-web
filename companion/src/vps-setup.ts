import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import https from 'node:https';
import { isIPv4 } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import QRCode from 'qrcode';
import { generateTotpSecret, otpauthUri, verifyTotp } from '../../server/src/crypto.ts';

export interface VpsTarget { host: string; port: number }
export interface VpsSetupState extends VpsTarget {
  phase: 'idle' | 'installing' | 'account' | 'ready' | 'error';
  message: string;
  totpSecret?: string;
  uri?: string;
  qrDataUrl?: string;
}
interface AccountInput { username: string; password: string; code: string }
interface Operations {
  install(target: VpsTarget, progress: (message: string) => void, signal: AbortSignal, identityFile?: string): Promise<void>;
  mobile?(target: VpsTarget, signal: AbortSignal, identityFile?: string): Promise<void>;
  account(target: VpsTarget, data: AccountInput & { totpSecret: string }, signal: AbortSignal, identityFile?: string): Promise<void>;
  configured(target: VpsTarget, signal: AbortSignal): Promise<boolean>;
}

export function vpsTarget(input: unknown): VpsTarget {
  const { host, port = 22 } = (input ?? {}) as Partial<VpsTarget>;
  if (typeof host !== 'string' || !isIPv4(host)) throw new Error('Укажите публичный IPv4-адрес VPS.');
  const [a, b, c] = host.split('.').map(Number);
  if ([0, 10, 127].includes(a) || a >= 224 || (a === 100 && b >= 64 && b < 128)
    || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32)
    || (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99)))
    || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113))
    throw new Error('Для установки нужен публичный IPv4-адрес VPS.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SSH-порт должен быть от 1 до 65535.');
  if ([80, 443, 8787, 9443].includes(port)) throw new Error('Порт SSH совпадает с одним из портов AI-web.');
  return { host, port };
}

const stages: Record<string, string> = {
  preflight: 'Проверяем систему и существующие службы…',
  packages: 'Устанавливаем системные пакеты…', server: 'Устанавливаем AI-web…',
  providers: 'Подготавливаем AI-провайдеров…', network: 'Настраиваем HTTPS и сетевой доступ…',
  health: 'Проверяем службу AI-web…', mobile: 'Настраиваем защищённый вход с телефона…',
};

// Both commands use only the trusted desktop bundle. Never run a file from
// the web-service user's writable checkout as root on an existing VPS.
export const stageRelease = (mobileOnly: boolean) => [
  'set -eu', 'umask 077', 'dir=$(mktemp -d /root/.ai-web-install.XXXXXXXX)',
  "trap 'rm -rf -- \"$dir\"' EXIT", 'cd "$dir"', 'cat > release.tar.gz',
  'tar -xzf release.tar.gz', 'umask 022',
  mobileOnly ? 'bash deploy/mobile-access.sh migrate "$1" </dev/null' : 'bash deploy/bootstrap-vps.sh "$1" </dev/null',
].join('\n');
const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

// No key bytes are sent over IPC. If needed, tighten this file's mode only after explicit consent.
export async function prepareIdentityFile(value: string, confirm: (path: string) => Promise<boolean>) {
  if (!path.isAbsolute(value) || /[\x00-\x1f\x7f%]|\$\{/.test(value))
    throw new Error('Выберите файл ключа без управляющих символов, % и подстановок SSH в пути.');
  if (!(await fs.stat(value)).isFile()) throw new Error('Выберите файл приватного SSH-ключа.');
  const file = await fs.open(value, 'r');
  try {
    const meta = await file.stat();
    if (!meta.isFile()) throw new Error('Выберите файл приватного SSH-ключа.');
    const header = Buffer.alloc(64);
    await file.read(header, 0, header.length, 0);
    const end = header.indexOf(10);
    const firstLine = end < 0 ? '' : header.toString('ascii', 0, end).trimEnd();
    header.fill(0);
    if (!/^-----BEGIN (?:(?:OPENSSH|RSA|EC|DSA|ENCRYPTED) )?PRIVATE KEY-----$/.test(firstLine))
      throw new Error('Выберите приватный ключ в формате OpenSSH или PEM.');
    if (meta.mode & 0o077) {
      if (!await confirm(value)) return null;
      await file.chmod(meta.mode & 0o600);
    }
    return value;
  } finally { await file.close(); }
}

function sshError(diagnostic: string) {
  if (/host key verification failed|identification has changed/i.test(diagnostic))
    return 'Не удалось подтвердить ключ SSH-сервера. Проверьте отпечаток ключа у хостинга.';
  if (/permission denied|authentication failed/i.test(diagnostic))
    return 'VPS отклонил вход root. Проверьте пароль или выбранный SSH-ключ.';
  if (/timed out|operation timed out|connection refused|no route to host/i.test(diagnostic))
    return 'Не удалось подключиться по SSH. Проверьте адрес, порт и доступность VPS.';
  return 'SSH-соединение прервано. Проверьте подключение и повторите настройку.';
}

export function sshArguments(target: VpsTarget, command: string, identityFile?: string) {
  return ['-T', '-p', String(target.port), '-l', 'root',
    '-o', 'StrictHostKeyChecking=ask', '-o', 'ConnectTimeout=15',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
    '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', '-o', 'ControlPath=none', '-o', 'ProxyCommand=none',
    ...(identityFile ? ['-i', identityFile, '-o', 'IdentitiesOnly=yes'] : []),
    '-o', 'HostName=' + target.host, target.host, command];
}

async function ssh(target: VpsTarget, env: NodeJS.ProcessEnv, command: string, input: number | string,
  signal: AbortSignal, identityFile?: string, progress?: (message: string) => void) {
  const uploading = typeof input === 'number';
  const deadline = AbortSignal.timeout(uploading ? 40 * 60_000 : 3 * 60_000);
  const child = spawn('/usr/bin/ssh', sshArguments(target, command, identityFile), {
    env, stdio: [uploading ? input : 'pipe', 'pipe', 'pipe'],
    signal: AbortSignal.any([signal, deadline]),
  });
  let diagnostic = '', message = '';
  for (const stream of [child.stdout!, child.stderr!]) {
    let tail = '';
    stream.setEncoding('utf8').on('data', (chunk: string) => {
      if (stream === child.stderr) diagnostic = (diagnostic + chunk).slice(-4096);
      if (!uploading) return;
      const lines = (tail + chunk).split('\n');
      tail = lines.pop()!.slice(-1024);
      for (const line of lines) {
        const match = /^AIWEB_STAGE (\w+)$/.exec(line.trim());
        if (match && Object.hasOwn(stages, match[1])) progress?.(stages[match[1]]);
        if (line.startsWith('AIWEB_ERROR ')) message = line.slice(12, 340).replace(/[\x00-\x1f\x7f]/g, ' ');
      }
    });
  }
  if (typeof input === 'string') {
    child.stdin!.on('error', () => {}); // The exit status reports early SSH or remote-command failure.
    child.stdin!.end(input);
  }
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', () => reject(new Error(deadline.aborted ? 'Время ожидания истекло. Повторите настройку для продолжения.' : 'Сеанс SSH остановлен.')));
    child.once('close', resolve);
  });
  if (code === 0 || (!uploading && code === 3)) return;
  if (code === 255 || code === null) throw new Error(sshError(diagnostic));
  if (uploading) throw new Error(message || 'Установка на VPS остановилась. Проверьте совместимость сервера и повторите.');
  if (diagnostic.includes('Код 2FA не подошёл')) throw new Error('Код 2FA не подошёл. Проверьте время в аутентификаторе и введите текущий код.');
  throw new Error('Не удалось создать учётную запись на VPS. Повторите настройку.');
}

function authStatus(host: string, signal: AbortSignal, port = 443): Promise<{ configured: boolean; mobile?: boolean }> {
  return new Promise((resolve, reject) => {
    const req = https.get({ hostname: host, port, path: '/api/auth/status', rejectUnauthorized: true, signal }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('error', reject);
      res.on('data', (part: string) => {
        body += part;
        if (body.length > 4096) res.destroy(new Error('Некорректный ответ AI-web.'));
      });
      res.on('end', () => {
        try {
          const value = JSON.parse(body);
          if (res.statusCode !== 200 || typeof value.configured !== 'boolean' || value.authenticated !== false || typeof value.locked !== 'boolean')
            throw new Error('Некорректный ответ AI-web.');
          resolve({ configured: value.configured, mobile: value.mobile });
        } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
  });
}
export function vpsOperations(env: () => NodeJS.ProcessEnv): Operations {
  async function upload(target: VpsTarget, signal: AbortSignal, mobileOnly: boolean, identityFile?: string, progress?: (message: string) => void) {
    const file = await fs.open(new URL('./assets/vps-release.tar.gz', import.meta.url)).catch(() => {
      throw new Error('В приложении отсутствует пакет установки VPS. Установите полную сборку AI-web.');
    });
    try {
      await ssh(target, env(), 'exec /bin/sh -c ' + shellQuote(stageRelease(mobileOnly)) + ' ai-web ' + target.host,
        file.fd, signal, identityFile, progress);
    } finally { await file.close(); }
  }
  async function checkMobile(target: VpsTarget, signal: AbortSignal) {
    const status = await authStatus(target.host, AbortSignal.any([signal, AbortSignal.timeout(8000)]), 9443).catch(() => null);
    if (status?.mobile !== true) throw new Error('Мобильный вход недоступен. Разрешите входящий TCP 9443 в панели хостинга и повторите проверку.');
  }
  return {
    install: (target, progress, signal, identityFile) => upload(target, signal, false, identityFile, progress),
    async mobile(target, signal, identityFile) {
      const current = await authStatus(target.host, AbortSignal.any([signal, AbortSignal.timeout(8000)])).catch(() => null);
      if (!current) throw new Error('Проверьте доступ к AI-web с этого Mac.');
      if (current.mobile !== false || !current.configured) throw new Error('Сначала обновите AI-web на VPS и завершите настройку учётной записи.');
      if (await checkMobile(target, signal).then(() => true, () => false)) return;
      await upload(target, signal, true, identityFile);
      await checkMobile(target, signal);
    },
    async account(target, data, signal, identityFile) {
      await ssh(target, env(), 'exec runuser -u dev -- env -i -C /home/dev HOME=/home/dev USER=dev LANG=C.UTF-8 PATH=/home/dev/.local/bin:/usr/bin:/bin /home/dev/.local/bin/claude-web setup-first',
        JSON.stringify(data), signal, identityFile);
    },
    async configured(target, signal) {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
      while (!deadline.aborted) {
        const status = await authStatus(target.host, AbortSignal.any([deadline, AbortSignal.timeout(5000)])).catch(() => null);
        if (status) {
          await checkMobile(target, deadline);
          return status.configured;
        }
        await delay(2500, undefined, { signal: deadline }).catch(() => {});
      }
      throw new Error('AI-web пока недоступен по HTTPS с этого Mac. Проверьте доступ к портам 80 и 443 у хостинга, затем повторите настройку.');
    },
  };
}

const initial: VpsSetupState = { phase: 'idle', host: '', port: 22, message: '' };
export class VpsSetup {
  state: VpsSetupState = { ...initial };
  private readonly pendingFile: string;
  private readonly ops: Operations;
  private readonly changed: () => void;
  private readonly stop = new AbortController();
  private identityFile?: string;
  private preparingMobile = false;
  get busy() { return this.preparingMobile || this.state.phase === 'installing'; }

  async mobile(site: string, port: number, identityFile?: string) {
    if (this.busy || this.state.phase === 'account') throw new Error('Сначала завершите текущую настройку VPS.');
    if (!site || !this.ops.mobile) throw new Error('Сохраните адрес действующего AI-web.');
    const target = vpsTarget({ host: new URL(site).hostname, port });
    if (site !== 'https://' + target.host) throw new Error('Нужен основной адрес AI-web без порта.');
    this.preparingMobile = true;
    try {
      await this.ops.mobile(target, AbortSignal.any([this.stop.signal, AbortSignal.timeout(150_000)]), identityFile);
    } finally { this.preparingMobile = false; }
  }
  constructor(profile: string, ops: Operations, changed: () => void) {
    this.pendingFile = path.join(profile, 'vps-pending.json');
    this.ops = ops;
    this.changed = changed;
  }
  private set(state: VpsSetupState) { this.state = state; this.changed(); }
  async restore() {
    try {
      const target = vpsTarget(JSON.parse(await fs.readFile(this.pendingFile, 'utf8')));
      this.set({ ...target, phase: 'error', message: 'Вы уже начали настройку этого VPS. Продолжите, чтобы проверить сервер.' });
    } catch { /* No valid pending installation. */ }
  }
  async opened(site: string) {
    if (this.state.phase === 'ready' && site === 'https://' + this.state.host) {
      await fs.rm(this.pendingFile, { force: true });
      this.set({ ...initial });
    }
  }
  close() { this.stop.abort(); }

  install(input: unknown, identityFile?: string) {
    if (this.busy) throw new Error('Настройка уже выполняется.');
    const target = vpsTarget(input);
    this.identityFile = identityFile;
    this.set({ ...target, phase: 'installing', message: 'Подключаемся к VPS и передаём пакет установки…' });
    return this.deploy(target).catch((error: Error) => this.set({ ...target, phase: 'error', message: error.message }));
  }
  private async deploy(target: VpsTarget) {
    await fs.writeFile(this.pendingFile + '.tmp', JSON.stringify(target), { mode: 0o600 });
    await fs.rename(this.pendingFile + '.tmp', this.pendingFile);
    await this.ops.install(target, (message) => this.set({ ...target, phase: 'installing', message }), this.stop.signal, this.identityFile);
    this.set({ ...target, phase: 'installing', message: 'Проверяем HTTPS-соединение с этого Mac…' });
    if (await this.ops.configured(target, this.stop.signal)) {
      this.ready(target);
      return;
    }
    const totpSecret = generateTotpSecret(), uri = otpauthUri(totpSecret, target.host, 'AI-web');
    const qrDataUrl = await QRCode.toDataURL(uri, { width: 220, margin: 4 });
    this.set({ ...target, phase: 'account', totpSecret, uri, qrDataUrl, message: '' });
  }
  account(input: unknown) {
    const previous = this.state;
    if (previous.phase !== 'account' || !previous.totpSecret) throw new Error('Сначала завершите установку VPS.');
    const { username, password, code } = (input ?? {}) as Partial<AccountInput>;
    if (typeof username !== 'string' || !username.trim() || username !== username.trim() || username.length > 128 || /[\x00-\x1f\x7f]/.test(username))
      throw new Error('Укажите логин длиной до 128 символов.');
    if (typeof password !== 'string' || password.length < 12 || password.length > 500)
      throw new Error('Пароль должен содержать от 12 до 500 символов.');
    if (typeof code !== 'string' || verifyTotp(previous.totpSecret, code, -1) === null)
      throw new Error('Проверьте код и время в аутентификаторе.');
    const target = { host: previous.host, port: previous.port };
    this.set({ ...target, phase: 'installing', message: 'Сохраняем учётную запись на VPS…' });
    return this.finish(target, { username, password, code, totpSecret: previous.totpSecret }, previous);
  }
  private async finish(target: VpsTarget, data: AccountInput & { totpSecret: string }, previous: VpsSetupState) {
    try {
      await this.ops.account(target, data, this.stop.signal, this.identityFile);
    } catch (error) {
      this.set({ ...previous, message: (error as Error).message });
      return;
    }
    try {
      if (!await this.ops.configured(target, this.stop.signal)) throw new Error('Сервер пока не подтвердил создание учётной записи. Повторите настройку.');
      this.ready(target);
    } catch (error) {
      this.set({ ...target, phase: 'error', message: (error as Error).message });
    }
  }
  private ready(target: VpsTarget) {
    this.identityFile = undefined;
    this.set({ ...target, phase: 'ready', message: 'Сервер готов. Теперь можно войти в AI-web.' });
  }
}
