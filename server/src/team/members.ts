import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const INVITE_TTL = 10 * 60_000;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const token = () => randomBytes(24).toString('base64url');

export interface TeamMember {
  nodeId: string;
  telegramId: number;
}

/**
 * Membership for one team. The enrolling node must already have been authenticated by the transport.
 * A Telegram user approves the same pairing in a private message to the team bot.
 */
export class TeamMembers {
  private db: DatabaseSync;
  private now: () => number;

  constructor(path: string, now = Date.now) {
    this.now = now;
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS instance(
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        id TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS members(
        node_id TEXT PRIMARY KEY,
        telegram_id INTEGER UNIQUE NOT NULL CHECK(telegram_id > 0)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS invitations(
        invitation TEXT PRIMARY KEY,
        telegram_id INTEGER UNIQUE NOT NULL CHECK(telegram_id > 0),
        expires INTEGER NOT NULL,
        node_id TEXT UNIQUE,
        confirmation TEXT UNIQUE
      ) STRICT;
    `);
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('invitations') WHERE name = 'key_id'").get()) {
      this.db.exec('ALTER TABLE invitations ADD COLUMN key_id TEXT');
    }
    this.db.prepare('INSERT OR IGNORE INTO instance VALUES (1, ?)').run(randomUUID());
    this.nodeId = String(this.db.prepare('SELECT id FROM instance').get()!.id);
    this.expire();
  }

  readonly nodeId: string;

  private expire() {
    this.db.prepare('DELETE FROM invitations WHERE expires <= ?').run(this.now());
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.expire();
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  find(telegramId: number): TeamMember | undefined {
    const row = this.db.prepare('SELECT node_id FROM members WHERE telegram_id = ?').get(telegramId);
    return row && { nodeId: String(row.node_id), telegramId };
  }

  all(): TeamMember[] {
    return this.db.prepare('SELECT node_id, telegram_id FROM members ORDER BY telegram_id').all()
      .map(row => ({ nodeId: String(row.node_id), telegramId: Number(row.telegram_id) }));
  }

  registerOwner(id: number) {
    this.db.prepare('INSERT OR IGNORE INTO members VALUES (?, ?)').run(this.nodeId, id);
    if (this.find(id)?.nodeId !== this.nodeId) throw Error();
  }

  invitations() {
    this.expire();
    return this.db.prepare('SELECT invitation, telegram_id, expires, key_id FROM invitations ORDER BY expires').all()
      .map(row => ({ ref: String(row.invitation).slice(0, 20), telegramId: Number(row.telegram_id), expiresAt: Number(row.expires),
        keyId: row.key_id ? String(row.key_id) : undefined }));
  }

  /** Cancel only the invitation. Never remove a member who just completed pairing. */
  cancel(telegramId: number, ref?: string) {
    return this.db.prepare(`DELETE FROM invitations WHERE telegram_id = ?
      AND (? IS NULL OR substr(invitation, 1, 20) = ?) RETURNING key_id`).get(telegramId, ref ?? null, ref ?? null)
      ?.key_id as string | null | undefined;
  }

  /** Reissuing an invitation invalidates both steps of the previous one. */
  invite(telegramId: number, enrollment?: { id: string; expiresAt: number }) {
    if (!Number.isSafeInteger(telegramId) || telegramId <= 0) throw new Error('Неверный Telegram ID');
    return this.transaction(() => {
      if (this.find(telegramId)) throw new Error('Telegram уже привязан');
      const code = token();
      const expiresAt = Math.min(this.now() + INVITE_TTL, enrollment?.expiresAt ?? Infinity);
      if (expiresAt <= this.now()) throw new Error('Срок ключа истёк');
      this.db.prepare('DELETE FROM invitations WHERE telegram_id = ?').run(telegramId);
      this.db.prepare('INSERT INTO invitations (invitation, telegram_id, expires, key_id) VALUES (?, ?, ?, ?)')
        .run(digest(code), telegramId, expiresAt, enrollment?.id ?? null);
      return { code, expiresAt, ref: digest(code).slice(0, 20) };
    });
  }

  /** Return this payload only to the joining instance. It fits Telegram's /start deep link. */
  claim(code: string, nodeId: string, expectedId?: number) {
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(nodeId)) throw new Error('Неверный ID инстанса');
    return this.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM members WHERE node_id = ?').get(nodeId)) throw new Error('Инстанс уже привязан');
      const payload = 'team_' + token();
      const result = this.db.prepare(`
        UPDATE invitations SET node_id = ?, confirmation = ?
        WHERE invitation = ? AND node_id IS NULL AND telegram_id = COALESCE(?, telegram_id)
      `).run(nodeId, digest(payload), digest(code), expectedId ?? null);
      if (!result.changes) throw new Error('Приглашение недействительно или истекло');
      return payload;
    });
  }

  /** Called only by the Telegram receiver. Never accept a sender id supplied in a command. */
  confirm(message: unknown): TeamMember | undefined {
    const m = message as { chat?: { type?: string; id?: number }; from?: { id?: number; is_bot?: boolean };
      text?: string; forward_origin?: unknown; sender_chat?: unknown; via_bot?: unknown } | null;
    const id = m?.from?.id;
    if (!id || !Number.isSafeInteger(id) || id < 0 || m?.chat?.type !== 'private' || m.chat.id !== id ||
        m.from?.is_bot || m.forward_origin || m.sender_chat || m.via_bot || typeof m.text !== 'string') return;
    const payload = /^\/start (team_[A-Za-z0-9_-]{32})$/.exec(m.text)?.[1];
    if (!payload) return;
    return this.transaction(() => {
      const row = this.db.prepare('DELETE FROM invitations WHERE confirmation = ? AND telegram_id = ? RETURNING node_id')
        .get(digest(payload), id);
      if (!row) return;
      this.db.prepare('INSERT INTO members VALUES (?, ?)').run(row.node_id, id);
      return { nodeId: String(row.node_id), telegramId: id };
    });
  }

  revoke(telegramId: number) {
    this.transaction(() => {
      this.db.prepare('DELETE FROM invitations WHERE telegram_id = ?').run(telegramId);
      this.db.prepare('DELETE FROM members WHERE telegram_id = ?').run(telegramId);
    });
  }

  close() { this.db.close(); }
}
