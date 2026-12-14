import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { isIPv4, type Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const VERSION = '1.106.5';
const builds = {
  x64: ['amd64', '260dac5f494b7cac5f15afcf52231295e225d7d4200d3cee5af8ba53bc6ccf60'],
  arm64: ['arm64', '1b73d75f98f3cbc86783b6a8354e1c1935946b025703311cf3dee2ba473b0c14'],
};
export const TEAM_PORT = 47831;

export function tailAddress(host: string) {
  return typeof host === 'string' && isIPv4(host) && host.startsWith('100.') &&
    Number(host.split('.')[1]) >= 64 && Number(host.split('.')[1]) <= 127 && host !== '100.100.100.100';
}

export function authKey(key: unknown): key is string {
  return typeof key === 'string' && /^tskey-auth-[a-zA-Z0-9_-]{16,200}$/.test(key);
}

async function install(dir: string, signal: AbortSignal) {
  if (process.platform !== 'linux' || (process.arch !== 'x64' && process.arch !== 'arm64')) {
    throw new Error('Для команды нужен Linux x64 или arm64.');
  }
  const [arch, sha] = builds[process.arch];
  const base = `tailscale_${VERSION}_${arch}`;
  const target = join(dir, base);
  if (existsSync(join(target, 'tailscaled')) && existsSync(join(target, 'tailscale'))) return target;
  const temp = mkdtempSync(join(dir, '.install-'));
  try {
    const file = join(temp, 'archive.tgz');
    await exec('curl', ['-q', '-fsSL', '--proto', '=https', '--max-time', '120', '-o', file,
      `https://pkgs.tailscale.com/stable/${base}.tgz`], { signal });
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    if (hash.digest('hex') !== sha) throw new Error('Tailscale checksum mismatch');
    await exec('tar', ['-xzf', file, '-C', temp, base + '/tailscaled', base + '/tailscale'], { signal });
    renameSync(join(temp, base), target);
    return target;
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

/** Tailscale LocalAPI UserDial. Never fall back to a normal TCP connection, including on Dial-Self. */
export function tailDial(socketPath: string, host: string, signal: AbortSignal) {
  if (!tailAddress(host)) throw new Error('Некорректный адрес участника');
  return new Promise<Socket>((resolve, reject) => {
    const req = request({
      socketPath, path: '/localapi/v0/dial', method: 'POST', agent: false, signal,
      headers: { Host: 'local-tailscaled.sock', Connection: 'upgrade', Upgrade: 'ts-dial',
        'Dial-Host': host, 'Dial-Port': String(TEAM_PORT), 'Dial-Network': 'tcp' },
    });
    const timer = setTimeout(() => req.destroy(new Error('Tailscale timeout')), 10_000);
    req.once('close', () => clearTimeout(timer));
    req.once('error', reject);
    req.once('response', res => { res.destroy(); reject(new Error('Tailscale dial failed')); });
    req.once('upgrade', (res, socket, head) => {
      clearTimeout(timer);
      if (res.statusCode !== 101 || res.headers.upgrade !== 'ts-dial' || head.length) {
        socket.destroy();
        reject(new Error('Invalid Tailscale upgrade'));
      } else resolve(socket as Socket);
    });
    req.end();
  });
}

export interface BrowserLogin {
  signal: AbortSignal;
  show: (url: string) => void;
}

export function loginUrl(output: string) {
  const match = /"AuthURL"\s*:\s*"(https:\/\/login\.tailscale\.com\/a\/[a-zA-Z0-9_-]{6,256})"/.exec(output);
  return match?.[1];
}

export interface TeamNetwork {
  start(key?: string, login?: BrowserLogin): Promise<string>;
  serve(port: number): Promise<void>;
  dial(host: string): Promise<Socket>;
  stop(leave: boolean): Promise<void>;
}

/** Isolated from the host VPN, its expiring access toggle, system routes, DNS and SSH. */
export class TailscaleNetwork implements TeamNetwork {
  private root: string;
  private state: string;
  private socket: string;
  private cli = '';
  private daemon?: ChildProcess;
  private forwarding?: ChildProcess;
  private stopSignal = new AbortController();
  private onExit: () => void;

  constructor(root: string, onExit: () => void) {
    this.root = root;
    this.state = join(root, 'network');
    this.socket = join(this.state, 'daemon.sock');
    this.onExit = onExit;
  }

  private async run(...args: string[]) {
    const { stdout } = await exec(this.cli, ['--socket=' + this.socket, ...args],
      { timeout: 35_000, signal: this.stopSignal.signal, maxBuffer: 4 * 1024 * 1024 });
    return stdout.trim();
  }

  async start(key?: string, login?: BrowserLogin) {
    const signal = login ? AbortSignal.any([login.signal, this.stopSignal.signal]) : this.stopSignal.signal;
    if (key !== undefined && !authKey(key)) throw new Error('Нужен ключ Tailscale');
    mkdirSync(this.state, { recursive: true, mode: 0o700 });
    const bin = await install(this.root, signal);
    signal.throwIfAborted();
    this.cli = join(bin, 'tailscale');
    rmSync(this.socket, { force: true });
    const daemon = this.daemon = spawn(join(bin, 'tailscaled'), [
      '--tun=userspace-networking', '--socket=' + this.socket, '--statedir=' + this.state,
      '--state=' + join(this.state, 'tailscaled.state'), '--port=0', '--no-logs-no-support',
    ], { stdio: 'ignore' });
    daemon.on('error', () => {});
    daemon.once('close', () => { if (!signal.aborted) this.onExit(); });
    for (let n = 0; n < 100 && !existsSync(this.socket); n++) await delay(100, undefined, { signal });
    if (login) {
      // The command waits for the user to approve this specific node. Never log the sign-in link.
      await new Promise<void>((resolve, reject) => {
        const child = spawn(this.cli, ['--socket=' + this.socket, 'up', '--json', '--force-reauth',
          '--accept-dns=false', '--accept-routes=false', '--hostname=ai-web-' + randomBytes(5).toString('hex'),
          '--timeout=5m'], { signal, stdio: ['ignore', 'pipe', 'ignore'] });
        let output = '';
        child.on('error', reject);
        child.once('close', code => code === 0 ? resolve() : reject(Error('Tailscale login failed')));
        child.stdout.on('data', chunk => {
          output = (output + chunk).slice(-16384);
          const url = loginUrl(output);
          if (url && !signal.aborted) { login.show(url); output = ''; }
        });
      });
    } else if (key) {
      // Only a private path appears in argv. Never log the key, even on a failed enrollment.
      const file = join(this.state, 'enroll-' + randomBytes(8).toString('hex'));
      writeFileSync(file, key, { flag: 'wx', mode: 0o600 });
      try {
        await this.run('up', '--auth-key=file:' + file, '--accept-dns=false', '--accept-routes=false',
          '--hostname=ai-web-' + randomBytes(5).toString('hex'), '--timeout=30s');
      } finally { rmSync(file, { force: true }); }
    }
    for (let n = 0; n < 30; n++) {
      const ip = (await this.run('ip', '-4').catch(() => '')).split('\n')[0];
      if (tailAddress(ip)) return ip;
      await delay(500, undefined, { signal });
    }
    throw new Error('Tailscale не выдал адрес');
  }

  async serve(port: number) {
    // A foreground mapping disappears with the child. Never persist an ephemeral loopback port.
    const child = this.forwarding = spawn(this.cli, ['--socket=' + this.socket, 'serve',
      '--tcp=' + TEAM_PORT, 'tcp://127.0.0.1:' + port], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(Error()); }, 12_000);
      child.on('error', reject);
      child.once('close', () => {
        clearTimeout(timer);
        reject(Error());
        if (!this.stopSignal.signal.aborted) this.onExit();
      });
      let output = '';
      child.stdout.on('data', chunk => {
        output = (output + chunk).slice(-4096);
        if (output.includes('Press Ctrl+C to exit.')) { clearTimeout(timer); resolve(); }
      });
    });
  }

  async dial(host: string) {
    // A just-enrolled device can see its own address before the first peer map arrives.
    // Retry only the transport. Never replay a claim or a task.
    const signal = this.stopSignal.signal;
    for (let attempt = 0; ; attempt++) {
      try { return await tailDial(this.socket, host, signal); }
      catch (error) {
        if (attempt === 2 || signal.aborted || !tailAddress(host)) throw error;
        await delay(1000 * (attempt + 1), undefined, { signal });
      }
    }
  }

  async stop(leave: boolean) {
    const child = this.daemon;
    if (child && leave && child.exitCode === null) {
      await exec(this.cli, ['--socket=' + this.socket, 'logout'], { timeout: 3000 }).catch(() => {});
    }
    this.stopSignal.abort();
    this.forwarding?.kill();
    if (child?.pid && child.exitCode === null && !child.signalCode) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => child.kill('SIGKILL'), 2500);
        child.once('close', () => { clearTimeout(timer); resolve(); });
        child.kill('SIGTERM');
      });
    }
    if (leave) rmSync(this.state, { recursive: true, force: true });
  }
}
