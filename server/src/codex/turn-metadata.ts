import fs from 'node:fs';
import { stat } from 'node:fs/promises';

interface TurnMetadata { model?: string; effort?: string }

/** Read only new complete rollout records; turn_context has the actual settings of each turn. */
export class CodexTurnMetadata {
  private file?: string;
  private offset = 0;
  private pending = Buffer.alloc(0);
  private turns = new Map<string, TurnMetadata>();

  async read(file: string): Promise<Map<string, TurnMetadata>> {
    try {
      const info = await stat(file);
      if (!info.isFile()) return this.turns;
      if (this.file !== file || info.size < this.offset) {
        this.file = file;
        this.offset = 0;
        this.pending = Buffer.alloc(0);
        this.turns.clear();
      }
      if (info.size <= this.offset) return this.turns;
      for await (const chunk of fs.createReadStream(file, { start: this.offset, end: info.size - 1 })) {
        this.offset += (chunk as Buffer).length;
        const bytes = Buffer.concat([this.pending, chunk as Buffer]);
        let start = 0;
        for (let end; (end = bytes.indexOf(10, start)) !== -1; start = end + 1) {
          try {
            const row = JSON.parse(bytes.subarray(start, end).toString('utf8'));
            const p = row?.payload;
            if (row?.type !== 'turn_context' || typeof p?.turn_id !== 'string') continue;
            const model = typeof p.model === 'string' ? p.model : undefined;
            const effort = typeof p.effort === 'string' ? p.effort : undefined;
            if (model || effort) this.turns.set(p.turn_id, { model, effort });
          } catch { /* damaged record: later records remain usable */ }
        }
        this.pending = bytes.subarray(start);
      }
    } catch { /* missing rollout: history can still be displayed without a label */ }
    return this.turns;
  }
}
