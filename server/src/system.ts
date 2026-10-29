import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR, readJson, writeJsonSync } from './config.ts';

// Host load straight from /proc: no dependencies, a few small reads per sample.

export interface DiskInfo {
  mount: string;
  device: string;
  total: number;
  used: number;
  /** what an unprivileged user can still write (df "Avail") */
  avail: number;
}

export interface SystemNow {
  at: number;
  /** busy share of all cores, 0–100 */
  cpu: number;
  cores: number;
  load: number[];
  mem: { total: number; used: number; cache: number; swapTotal: number; swapUsed: number };
  disk: DiskInfo | null;
}

export interface ProcInfo {
  pid: number;
  name: string;
  cmd: string;
  /** share of the whole machine, 0–100, like the CPU meter */
  cpu: number;
  rss: number;
  /** the chat whose Claude process this is, or one it started */
  session?: string;
}

const SAMPLE_MS = 5000;
const HISTORY = 720; // one hour

function getconf(name: string, fallback: number) {
  try {
    return Number(execFileSync('getconf', [name], { encoding: 'utf8' }).trim()) || fallback;
  } catch {
    return fallback;
  }
}
const PAGE = getconf('PAGESIZE', 4096);
const TICK = getconf('CLK_TCK', 100);
const CORES = os.cpus().length;

function readCpu() {
  // cpu  user nice system idle iowait irq softirq steal guest guest_nice — guest is already in user
  const v = fs.readFileSync('/proc/stat', 'utf8').split('\n', 1)[0].trim().split(/\s+/).slice(1, 9).map(Number);
  return { idle: v[3] + v[4], total: v.reduce((a, b) => a + b, 0) };
}

function readMem() {
  const m: Record<string, number> = {};
  for (const line of fs.readFileSync('/proc/meminfo', 'utf8').split('\n')) {
    const r = /^(\w+):\s+(\d+)/.exec(line);
    if (r) m[r[1]] = Number(r[2]) * 1024;
  }
  // "used" as free(1) and htop count it: what the kernel can't hand out without swapping.
  return {
    total: m.MemTotal,
    used: m.MemTotal - m.MemAvailable,
    cache: (m.Buffers || 0) + (m.Cached || 0) + (m.SReclaimable || 0),
    swapTotal: m.SwapTotal || 0,
    swapUsed: (m.SwapTotal || 0) - (m.SwapFree || 0),
  };
}

function statDisk(mount: string, device: string): DiskInfo | null {
  try {
    const s = fs.statfsSync(mount);
    return { mount, device, total: s.blocks * s.bsize, used: (s.blocks - s.bfree) * s.bsize, avail: s.bavail * s.bsize };
  } catch {
    return null;
  }
}

/** Real filesystems, one per device (bind mounts and snap images skipped). */
export function disks(): DiskInfo[] {
  const seen = new Set<string>();
  const out: DiskInfo[] = [];
  let mounts = '';
  try {
    mounts = fs.readFileSync('/proc/self/mounts', 'utf8');
  } catch {
    return out;
  }
  for (const line of mounts.split('\n')) {
    const [device, rawMount, type] = line.split(' ');
    if (!device?.startsWith('/dev/') || seen.has(device) || /^(squashfs|iso9660|udf)$/.test(type)) continue;
    seen.add(device);
    const d = statDisk(rawMount.replace(/\\(\d{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8))), device);
    if (d && d.total > 0) out.push(d);
  }
  return out;
}

const HISTORY_FILE = path.join(DATA_DIR, 'system-history.json');

let prevCpu = readCpu();
let now: SystemNow = sample();
/** [time, cpu %, memory %]; kept across restarts so the chart doesn't start empty */
const history: [number, number, number][] = readJson<[number, number, number][]>(HISTORY_FILE, []).filter(
  (h) => Array.isArray(h) && h[0] > Date.now() - HISTORY * SAMPLE_MS,
);

export function saveHistory() {
  try {
    writeJsonSync(HISTORY_FILE, history);
  } catch (err) {
    console.error('saving system history failed:', (err as Error).message);
  }
}

function sample(): SystemNow {
  const c = readCpu();
  const dt = c.total - prevCpu.total;
  const cpu = dt > 0 ? Math.max(0, Math.min(100, (1 - (c.idle - prevCpu.idle) / dt) * 100)) : 0;
  prevCpu = c;
  return {
    at: Date.now(),
    cpu: Math.round(cpu * 10) / 10,
    cores: CORES,
    load: os.loadavg().map((l) => Math.round(l * 100) / 100),
    mem: readMem(),
    disk: statDisk('/', ''),
  };
}

const listeners = new Set<(s: SystemNow) => void>();

function tick() {
  try {
    now = sample();
  } catch (err) {
    console.error('system sample failed:', (err as Error).message);
    return;
  }
  history.push([now.at, now.cpu, Math.round((now.mem.used / now.mem.total) * 1000) / 10]);
  if (history.length > HISTORY) history.splice(0, history.length - HISTORY);
  for (const l of listeners) l(now);
}
// The first CPU figure needs two readings: take it a second after start, not a full period later.
setTimeout(tick, 1000).unref();
setInterval(tick, SAMPLE_MS).unref();

export const systemNow = () => now;
export const historySince = (t: number) => history.filter((h) => h[0] > t);
export function onSample(fn: (s: SystemNow) => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// ---------- processes ----------

interface RawProc {
  pid: number;
  ppid: number;
  comm: string;
  ticks: number;
  rss: number;
}

function readProcs(): Map<number, RawProc> {
  const out = new Map<number, RawProc>();
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const s = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
      // "pid (comm) state ppid …": comm may hold spaces and parentheses
      const close = s.lastIndexOf(')');
      const f = s.slice(close + 2).split(' ');
      out.set(Number(name), {
        pid: Number(name),
        ppid: Number(f[1]),
        comm: s.slice(s.indexOf('(') + 1, close),
        ticks: Number(f[11]) + Number(f[12]),
        rss: Number(f[21]) * PAGE,
      });
    } catch {
      /* exited meanwhile */
    }
  }
  return out;
}

/** '' for kernel threads and processes we can't read */
function cmdline(pid: number) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0+$/, '').replaceAll('\0', ' ').slice(0, 300);
  } catch {
    return '';
  }
}

/** Node names its main thread "MainThread", so prefer the program's file name; "sshd: dev@pts/0"-style titles keep comm. */
function displayName(pid: number, comm: string, cmd: string) {
  if (pid === process.pid) return 'claude-web';
  const argv0 = cmd.split(' ', 1)[0];
  return argv0 && !argv0.includes(':') ? path.basename(argv0) : comm;
}

let prevProcs: { at: number; procs: Map<number, RawProc> } | null = null;
let lastTop: { at: number; list: ProcInfo[] } | null = null;

/**
 * Busiest processes, CPU measured since the previous call (a short pause on the first one).
 * `sessionPids`: pid of each chat's Claude process → chat id; children are counted to the chat.
 */
export async function topProcesses(sessionPids: Map<number, string>, limit = 25): Promise<ProcInfo[]> {
  if (lastTop && Date.now() - lastTop.at < 1500) return lastTop.list;
  if (!prevProcs || Date.now() - prevProcs.at > 60_000) {
    prevProcs = { at: Date.now(), procs: readProcs() };
    await new Promise((r) => setTimeout(r, 500));
  }
  const at = Date.now();
  const procs = readProcs();
  const seconds = (at - prevProcs.at) / 1000;
  const before = prevProcs.procs;
  prevProcs = { at, procs };

  const sessionOf = (pid: number) => {
    for (let p = pid, depth = 0; p > 1 && depth < 64; depth++) {
      const s = sessionPids.get(p);
      if (s) return s;
      p = procs.get(p)?.ppid ?? 0;
    }
    return undefined;
  };

  const rows = [...procs.values()].map((p) => {
    const prev = before.get(p.pid);
    const dTicks = prev ? Math.max(0, p.ticks - prev.ticks) : 0;
    return { p, cpu: seconds > 0 ? (dTicks / TICK / seconds / CORES) * 100 : 0 };
  });
  // The union of the busiest and the largest, so either sort order has full rows.
  const pick = new Set([
    ...[...rows].sort((a, b) => b.cpu - a.cpu).slice(0, limit),
    ...[...rows].sort((a, b) => b.p.rss - a.p.rss).slice(0, limit),
  ]);
  const list = [...pick].map(({ p, cpu }) => {
    const cmd = cmdline(p.pid);
    return {
      pid: p.pid,
      name: displayName(p.pid, p.comm, cmd),
      cmd: cmd || `[${p.comm}]`,
      cpu: Math.round(cpu * 10) / 10,
      rss: p.rss,
      session: sessionOf(p.pid),
    };
  });
  lastTop = { at, list };
  return list;
}
