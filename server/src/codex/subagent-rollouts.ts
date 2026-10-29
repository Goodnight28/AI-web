import { constants, type Dirent } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

interface Child { id: string; parentId: string; path: string }
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Older persisted subagent sources can be omitted by thread/list. Read only their metadata headers. */
export class CodexSubagentRollouts {
  private root: string;
  private archivedRoot: string;
  private refreshMs: number;
  private at = 0;
  private children: Child[] = [];
  private inflight?: Promise<Child[]>;
  private headers = new Map<string, Child | null>();
  private dirs = new Map<string, { mtime: number; entries: Dirent[] }>();

  constructor(home: string, refreshMs = 1500) {
    this.root = path.join(home, 'sessions'); this.archivedRoot = path.join(home, 'archived_sessions'); this.refreshMs = refreshMs;
  }

  async list(): Promise<Child[]> {
    if (Date.now() - this.at < this.refreshMs) return this.children;
    if (this.inflight) return this.inflight;
    const pending = this.scan(); this.inflight = pending;
    try { return await pending; } finally { if (this.inflight === pending) this.inflight = undefined; }
  }

  private async scan(): Promise<Child[]> {
    const files: string[] = [];
    const visited = new Set<string>();
    const walk = async (dir: string, depth: number) => {
      let s;
      try { s = await stat(dir); } catch (e: any) { if (e.code === 'ENOENT') return; throw e; }
      visited.add(dir);
      let cached = this.dirs.get(dir);
      if (!cached || cached.mtime !== s.mtimeMs) {
        const entries = await readdir(dir, { withFileTypes: true });
        cached = { mtime: s.mtimeMs, entries }; this.dirs.set(dir, cached);
      }
      for (const entry of cached.entries) {
        const file = path.join(dir, entry.name);
        if (depth < 3 && entry.isDirectory() && (depth === 0 ? /^\d{4}$/ : /^\d{2}$/).test(entry.name)) await walk(file, depth + 1);
        else if (depth === 3 && entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) files.push(file);
      }
    };
    await walk(this.root, 0);
    // Codex archives rollouts directly in archived_sessions, without date directories.
    await walk(this.archivedRoot, 3);
    const remaining = new Set(files);
    for (const file of this.headers.keys()) if (!remaining.has(file)) this.headers.delete(file);
    for (const dir of this.dirs.keys()) if (!visited.has(dir)) this.dirs.delete(dir);
    let index = 0;
    await Promise.all(Array.from({ length: Math.min(4, files.length) }, async () => {
      while (index < files.length) {
        const file = files[index++];
        if (!this.headers.has(file)) await this.header(file);
      }
    }));
    // Keep traversal order: an active rollout takes precedence over a duplicate archived copy.
    this.children = files.map((file) => this.headers.get(file)).filter((v): v is Child => v != null);
    this.at = Date.now(); return this.children;
  }

  private async header(file: string) {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
    if (!handle) return;
    try {
      const buffer = Buffer.alloc(1024 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const end = buffer.subarray(0, bytesRead).indexOf(10);
      if (end < 0) return; // A partially written first line must be retried.
      let row: any;
      try { row = JSON.parse(buffer.subarray(0, end).toString('utf8')); } catch { this.headers.set(file, null); return; }
      const p = row?.payload;
      const source = p?.source?.subagent ?? p?.source?.subAgent;
      const parentId = source?.thread_spawn?.parent_thread_id;
      const id = p?.id;
      this.headers.set(file, row?.type === 'session_meta' && typeof id === 'string' && UUID.test(id) && typeof parentId === 'string' && UUID.test(parentId) && file.endsWith(`-${id}.jsonl`) ? { id, parentId, path: file } : null);
    } finally { await handle.close(); }
  }
}
