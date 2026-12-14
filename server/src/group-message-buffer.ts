import { DatabaseSync } from 'node:sqlite';

const MESSAGE_LIMIT = 100;

export type GroupMessageScope = {
  groupId: number;
  /** null for messages outside a topic. */
  topicId: number | null;
};

/** A new message from the group bot, after the caller has checked access. */
export type GroupMessage = GroupMessageScope & {
  updateId: number;
  messageId: number;
  senderId: number;
  sentAtMs: number;
  text: string;
};

/**
 * Use a dedicated SQLite file per bot. Retention is measured from the message's
 * send time. Updates are deduplicated until they expire, even if their text is
 * evicted earlier by the topic limit.
 */
export class GroupMessageBuffer {
  private readonly db: DatabaseSync;
  private readonly retentionMs: number;
  private readonly now: () => number;

  constructor(path: string, options: { retentionMs: number; now?: () => number }) {
    if (!Number.isSafeInteger(options.retentionMs) || options.retentionMs <= 0) {
      throw new RangeError('retentionMs must be a positive integer');
    }

    this.retentionMs = options.retentionMs;
    this.now = options.now ?? Date.now;
    this.db = new DatabaseSync(path, { enableForeignKeyConstraints: true });

    try {
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA secure_delete = ON;

        CREATE TABLE IF NOT EXISTS seen_updates (
          update_id INTEGER PRIMARY KEY,
          sent_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS seen_updates_expiry ON seen_updates (sent_at_ms);

        CREATE TABLE IF NOT EXISTS messages (
          update_id INTEGER PRIMARY KEY REFERENCES seen_updates (update_id) ON DELETE CASCADE,
          group_id INTEGER NOT NULL CHECK (group_id < 0),
          topic_id INTEGER NOT NULL CHECK (topic_id >= 0),
          message_id INTEGER NOT NULL,
          sender_id INTEGER NOT NULL,
          sent_at_ms INTEGER NOT NULL,
          text TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS messages_by_topic
          ON messages (group_id, topic_id, sent_at_ms, message_id, update_id);
      `);
      this.pruneExpired();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /** A replacement bot, owner or group must never inherit the previous discussion. */
  bind(scope: string) {
    this.db.exec('CREATE TABLE IF NOT EXISTS binding (scope TEXT PRIMARY KEY) STRICT');
    if (this.db.prepare('SELECT 1 FROM binding WHERE scope = ?').get(scope)) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DELETE FROM seen_updates; DELETE FROM binding');
      this.db.prepare('INSERT INTO binding VALUES (?)').run(scope);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Deduplicate a command without putting its text into later discussions. */
  mark(updateId: number, sentAtMs: number): boolean {
    return sentAtMs > this.now() - this.retentionMs && this.db.prepare(`
      INSERT INTO seen_updates (update_id, sent_at_ms) VALUES (?, ?)
      ON CONFLICT (update_id) DO NOTHING
    `).run(updateId, sentAtMs).changes === 1;
  }

  /** Returns true for a newly processed update, including one immediately evicted by the limit. */
  append(message: GroupMessage): boolean {
    const cutoff = this.now() - this.retentionMs;
    const topicId = message.topicId ?? 0;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.deleteExpired(cutoff);
      const inserted = this.mark(message.updateId, message.sentAtMs);
      if (inserted) {
        this.db.prepare(`
          INSERT INTO messages (update_id, group_id, topic_id, message_id, sender_id, sent_at_ms, text)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(message.updateId, message.groupId, topicId, message.messageId,
          message.senderId, message.sentAtMs, message.text);

        this.db.prepare(`
          DELETE FROM messages WHERE update_id IN (
            SELECT update_id FROM messages WHERE group_id = ? AND topic_id = ?
            ORDER BY sent_at_ms DESC, message_id DESC, update_id DESC
            LIMIT -1 OFFSET ?
          )
        `).run(message.groupId, topicId, MESSAGE_LIMIT);
      }

      this.db.exec('COMMIT');
      return inserted;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Returns the retained messages in chronological order, oldest first. */
  recent({ groupId, topicId }: GroupMessageScope): GroupMessage[] {
    const cutoff = this.now() - this.retentionMs;
    this.deleteExpired(cutoff);
    return this.db.prepare(`
      SELECT update_id AS updateId, group_id AS groupId, NULLIF(topic_id, 0) AS topicId,
             message_id AS messageId, sender_id AS senderId, sent_at_ms AS sentAtMs, text
      FROM messages
      WHERE group_id = ? AND topic_id = ? AND sent_at_ms > ?
      ORDER BY sent_at_ms, message_id, update_id
    `).all(groupId, topicId ?? 0, cutoff).map((row) => ({ ...row })) as GroupMessage[];
  }

  /** Can also be called periodically by the bot while there is no message traffic. */
  pruneExpired(): void {
    this.deleteExpired(this.now() - this.retentionMs);
  }

  close(): void {
    this.db.close();
  }

  private deleteExpired(cutoff: number): void {
    this.db.prepare('DELETE FROM seen_updates WHERE sent_at_ms <= ?').run(cutoff);
  }
}
