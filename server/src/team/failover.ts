import { createHash, createHmac, randomUUID } from 'node:crypto';
import type WebSocket from 'ws';
import type { LinearBinding } from '../linear.ts';
import { peerId } from './peers.ts';
import type { TeamMember } from './members.ts';
import type { TeamFrame } from './routing.ts';

export interface Endpoint { host: string; cert: string }
export interface Plan extends Endpoint {
  seed: string;
  backupId: number;
  witnessId: number;
}
export interface Publisher {
  botToken: string;
  destination: Omit<LinearBinding, 'groupId' | 'groupName' | 'since' | 'engine'>;
  groupId: number;
  groupName: string;
  username: string;
  since: number;
}
export interface Replica {
  revision: string;
  witnessId: number;
  backupId: number;
  // Only the designated backup gets a publisher. Everyone else gets a per-peer credential.
  receiver?: Publisher & { roster: (TeamMember & { digest: string })[] };
  upstream?: Endpoint & { credential: string };
}

export function revisionOf(plan: Plan, roster: TeamMember[]) {
  return createHash('sha256').update(plan.seed).update(JSON.stringify(roster)).digest('hex');
}

export function replicaFor(plan: Plan, owner: Publisher, roster: TeamMember[], peer: TeamMember, revision: string): Replica {
  const credential = (id: string) => createHmac('sha256', plan.seed).update(id).digest('base64url');
  const { witnessId, backupId, host, cert } = plan;
  if (peer.telegramId !== backupId) {
    return { revision, witnessId, backupId, upstream: { host, cert, credential: credential(peer.nodeId) } };
  }
  const { botToken, destination, groupId, groupName, username, since } = owner;
  return { revision, witnessId, backupId, receiver: {
    botToken, destination, groupId, groupName, username, since,
    roster: roster.map(m => ({ ...m, digest: peerId(credential(m.nodeId)) })),
  } };
}

export function control(socket: WebSocket, data: object) {
  if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'control', data }));
}

// The author can return an in-flight draft to either receiver. A member cannot invent commands.
export function receipt(token: string, f: TeamFrame) {
  return createHmac('sha256', token).update(JSON.stringify(['ai-web/task', f.groupId, f.updateId, f.messageId,
    f.senderId, f.date, f.topicId, f.replyTo, f.text])).digest('base64url');
}

// Linear accepts a client-generated UUID. Pin it to the originating Telegram message across retries.
export function issueId(botId: string, frame: TeamFrame) {
  const bytes = createHash('sha256').update(JSON.stringify([botId, frame.groupId, frame.messageId])).digest();
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return [bytes.subarray(0, 4), bytes.subarray(4, 6), bytes.subarray(6, 8), bytes.subarray(8, 10),
    bytes.subarray(10, 16)].map(b => b.toString('hex')).join('-');
}

type Instant = { wall: number; mono: number };
const now = (): Instant => ({ wall: Date.now(), mono: performance.now() });
const elapsed = (start: Instant, end: Instant) => Math.max(end.wall - start.wall, end.mono - start.mono);

/**
 * Fixed three voters. Primary needs either other voter. Backup needs the witness and must
 * have stopped voting for primary itself. On a partition the two quorums intersect.
 * The voter waits a full term before changing sides, including after process restart.
 * A receiver counts just half a term from the request (never from receipt of a delayed reply).
 */
export class Quorum {
  private clock: () => Instant;
  private term: number;
  private votes = new Map<number, Instant>();
  private sent = new Map<number, { nonce: string; at: Instant; revision: string }>();
  private primarySeen: Instant;
  private backupVote?: Instant;
  private revision = '';

  constructor(term = 12_000, clock = now) {
    this.term = term;
    this.clock = clock;
    this.primarySeen = clock();
  }

  // A restarting witness may have granted either side before crashing.
  recoverWitness() { this.backupVote = this.clock(); }

  private blocked(at?: Instant) {
    return !!at && this.clock().mono - at.mono < this.term;
  }

  primary() {
    this.primarySeen = this.clock();
    this.votes.clear();
    this.sent.clear();
    return !this.blocked(this.backupVote);
  }

  canCampaign() { return !this.blocked(this.primarySeen); }

  backup() {
    if (!this.canCampaign()) return false;
    this.backupVote = this.clock();
    return true;
  }

  configure(revision: string) {
    if (revision === this.revision) return;
    this.revision = revision;
    this.votes.clear();
    this.sent.clear();
  }

  request(id: number) {
    const nonce = randomUUID();
    this.sent.set(id, { nonce, at: this.clock(), revision: this.revision });
    return { op: 'vote', nonce, revision: this.revision };
  }

  acknowledge(id: number, reply: { nonce: string; revision: string }) {
    const pending = this.sent.get(id);
    if (!pending || pending.nonce !== reply.nonce || pending.revision !== reply.revision) return;
    this.sent.delete(id);
    if (elapsed(pending.at, this.clock()) < this.term / 2) this.votes.set(id, pending.at);
  }

  remaining() {
    const current = this.clock();
    return Math.max(0, ...[...this.votes.values()].map(sent => this.term / 2 - elapsed(sent, current)));
  }

  active(id?: number) {
    return [...this.votes].some(([voter, at]) => (id === undefined || voter === id) &&
      elapsed(at, this.clock()) < this.term / 2);
  }
}
