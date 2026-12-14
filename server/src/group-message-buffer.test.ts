import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { GroupMessageBuffer, type GroupMessage } from './group-message-buffer.ts';

const NOW = 1_800_000_000_000;
const RETENTION_MS = 60_000;
const GROUP = -1001234567890;
const OTHER_GROUP = -1009876543210;

function message(updateId: number, overrides: Partial<GroupMessage> = {}): GroupMessage {
  return {
    updateId,
    groupId: GROUP,
    topicId: 7,
    messageId: updateId,
    senderId: 42,
    sentAtMs: NOW,
    text: `Сообщение ${updateId}`,
    ...overrides,
  };
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'cw-group-message-buffer-'));
  const path = join(dir, 'group-messages.sqlite');
  let now = NOW;
  const options = { retentionMs: RETENTION_MS, now: () => now };
  let buffer = new GroupMessageBuffer(path, options);
  t.after(() => {
    buffer.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    path,
    get buffer() { return buffer; },
    advance(ms: number) { now += ms; },
    reopen() {
      buffer.close();
      buffer = new GroupMessageBuffer(path, options);
    },
  };
}

test('isolates groups, topics and messages outside a topic', (t) => {
  const { buffer } = fixture(t);
  const messages = [
    message(1, { text: "Черновик: 'проверить';\nкритерии готовности" }),
    message(2, { groupId: OTHER_GROUP, messageId: 1 }),
    message(3, { topicId: 8 }),
    message(4, { topicId: null }),
  ];

  for (const msg of messages) assert.equal(buffer.append(msg), true);
  for (const msg of messages) assert.deepEqual(buffer.recent(msg), [msg]);
  assert.deepEqual(buffer.recent({ groupId: OTHER_GROUP, topicId: null }), []);
});

test('keeps the newest 100 per group and topic even when updates arrive out of order', (t) => {
  const { buffer } = fixture(t);
  const otherTopic = message(104, { topicId: 8 });
  const otherGroup = message(105, { groupId: OTHER_GROUP });
  buffer.append(otherTopic);
  buffer.append(otherGroup);

  // These have the same timestamp and arrived newest first.
  for (let id = 102; id >= 1; id--) buffer.append(message(id));
  const late = message(103, { sentAtMs: NOW - 1000 });
  assert.equal(buffer.append(late), true);

  assert.deepEqual(buffer.recent(late).map((msg) => msg.messageId),
    Array.from({ length: 100 }, (_, index) => index + 3));
  assert.deepEqual(buffer.recent(otherTopic), [otherTopic]);
  assert.deepEqual(buffer.recent(otherGroup), [otherGroup]);
  assert.equal(buffer.append(late), false);
  assert.equal(buffer.append(message(1)), false);
});

test('recognizes a repeated update after reopening the database', (t) => {
  const f = fixture(t);
  const msg = message(1);
  assert.equal(f.buffer.append(msg), true);
  f.reopen();

  assert.equal(f.buffer.append(msg), false);
  assert.equal(f.buffer.append({ ...msg, groupId: OTHER_GROUP }), false);
  assert.deepEqual(f.buffer.recent(msg), [msg]);
  assert.deepEqual(f.buffer.recent({ groupId: OTHER_GROUP, topicId: msg.topicId }), []);
});

test('rolls back the update marker if the message cannot be written', (t) => {
  const { buffer } = fixture(t);
  assert.throws(() => buffer.append(message(1, { groupId: 42 })), /CHECK constraint failed/);
  const valid = message(1);
  assert.equal(buffer.append(valid), true);
  assert.deepEqual(buffer.recent(valid), [valid]);
});

test('expires messages and update markers at the retention boundary across groups', (t) => {
  const f = fixture(t);
  const older = message(1, { sentAtMs: NOW - 1 });
  const expiresNow = message(2, { groupId: OTHER_GROUP, topicId: null });
  assert.equal(f.buffer.append(older), true);
  assert.equal(f.buffer.append(expiresNow), true);
  f.advance(1);
  const fresh = message(3, { sentAtMs: NOW + 1 });
  assert.equal(f.buffer.append(fresh), true);

  f.advance(RETENTION_MS - 2);
  assert.deepEqual(f.buffer.recent(expiresNow), [expiresNow]);
  f.advance(1);
  f.buffer.pruneExpired();
  const reader = new DatabaseSync(f.path, { readOnly: true });
  t.after(() => reader.close());
  const storedMessages = reader.prepare('SELECT update_id FROM messages ORDER BY update_id');
  const seenUpdates = reader.prepare('SELECT update_id FROM seen_updates ORDER BY update_id');
  assert.deepEqual(storedMessages.all().map((row) => row.update_id), [3]);
  assert.deepEqual(seenUpdates.all().map((row) => row.update_id), [3]);
  assert.equal(f.buffer.append(expiresNow), false);
  assert.deepEqual(f.buffer.recent(expiresNow), []);
  assert.deepEqual(f.buffer.recent(fresh), [fresh]);

  f.advance(1);
  f.reopen();
  assert.deepEqual(storedMessages.all(), []);
  assert.deepEqual(seenUpdates.all(), []);
  assert.equal(f.buffer.append(fresh), false);
});
