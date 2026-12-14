import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { writeJsonSync } from '../config.ts';
import { sharedText, type SharedLine } from './project-types.ts';
import type { ClientItem } from '../transcripts.ts';

export type History = (id: string) => Promise<{ items: ClientItem[]; start: number } | undefined>;
interface Link { id: string; title: string; digest?: string; repo?: string }
interface State { key: string; links: Record<string, Link>; folders?: Record<string, string> }
interface Snapshot { action: 'sync'; id: string; title: string; messages: SharedLine[]; repo?: string }
type Push = (snapshot: Snapshot) => Promise<{ deleted?: boolean }>;

function snapshot(items: ClientItem[], start: number) {
  const lines = sharedText(items);
  if (!lines.length) return [];
  let budget = 504 * 1024;
  let i = lines.length;
  while (i > 0) {
    budget -= Buffer.byteLength(JSON.stringify(lines[i - 1])) + 1;
    if (budget < 0 || lines.length - i >= 1999) break;
    i--;
  }
  if (i === 0 && !start) return lines;
  const recent = lines.slice(i);
  if (!recent.length) {
    const last = lines.at(-1)!;
    recent.push({ role: last.role, text: last.text.slice(-75000) });
  }
  recent[0] = { ...recent[0], text: '… [Начало истории осталось у автора]\n' + recent[0].text };
  return recent;
}

// Only sessions explicitly created in this team are linked. The shared id is independent of the local session id.
export class TeamSync {
  private state: State;
  private file: string;
  private history: History;
  private push: Push;
  private queue = new Map<string, number>();
  private running = false;
  private closed = false;
  private timer: NodeJS.Timeout;
  private failed = new Set<string>();

  constructor(file: string, history: History, push: Push) {
    this.file = file;
    this.history = history;
    this.push = push;
    this.state = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { key: randomUUID(), links: {} };
    this.save();
    for (const id of Object.keys(this.state.links)) this.queue.set(id, 0);
    this.timer = setInterval(() => void this.flush(), 1000).unref();
  }

  private save() { writeJsonSync(this.file, this.state); }
  get key() { return this.state.key; }
  get delayed() { return this.failed.size; }
  has(id: string) { return Object.hasOwn(this.state.links, id); }
  local(id: string) { return Object.keys(this.state.links).find(k => this.state.links[k].id === id); }

  repo(id: string) { return this.state.links[id]?.repo; }
  folder(repo: string) { return this.state.folders && Object.hasOwn(this.state.folders, repo) ? this.state.folders[repo] : undefined; }
  bind(repo: string, cwd: string) {
    const folders = { ...this.state.folders, [repo]: cwd };
    writeJsonSync(this.file, { ...this.state, folders });
    this.state.folders = folders;
  }

  track(id: string, title: string, repo?: string) {
    if (this.closed || this.has(id)) return;
    this.state.links[id] = { id: randomUUID(), repo, title: title.trim().replace(/\s+/g, ' ').slice(0, 180) || 'Новый чат' };
    this.save();
    this.changed(id);
  }

  changed(id: string, title?: string) {
    if (this.closed || !this.has(id)) return;
    if (title) { this.state.links[id].title = title.slice(0, 180); this.save(); }
    this.queue.set(id, 0);
  }

  detach(shared: string) {
    const id = this.local(shared);
    if (!id || this.closed) return;
    delete this.state.links[id];
    this.failed.delete(id);
    this.queue.delete(id);
    this.save();
  }

  // Serialize writes per local node. A newer change during an upload stays queued.
  async flush() {
    if (this.running || this.closed) return;
    this.running = true;
    try {
      for (const [id, after] of [...this.queue]) {
        if (this.closed) return;
        const link = this.state.links[id];
        if (!link || Date.now() < after) continue;
        this.queue.delete(id);
        try {
          const history = await this.history(id);
          if (this.closed || !this.has(id)) continue;
          if (!history) throw Error();
          const messages = snapshot(history.items, history.start);
          if (!messages.length) { this.queue.set(id, Date.now() + 15000); continue; }
          const body = { action: 'sync' as const, id: link.id, repo: link.repo, title: link.title, messages };
          const digest = createHash('sha256').update(JSON.stringify(body)).digest('hex');
          if (link.digest !== digest) {
            const result = await this.push(body);
            if (this.closed || !this.has(id)) continue;
            if (result.deleted) { this.detach(link.id); continue; }
            link.digest = digest;
            this.save();
          }
          this.failed.delete(id);
        } catch {
          if (this.closed || !this.has(id)) continue;
          this.failed.add(id);
          if (!this.queue.has(id)) this.queue.set(id, Date.now() + 5000);
        }
      }
    } finally { this.running = false; }
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    this.queue.clear();
  }
}
