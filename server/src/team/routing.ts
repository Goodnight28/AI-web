import { taskRequest, type GroupIssues } from '../group-issues.ts';
import type { TeamMember, TeamMembers } from './members.ts';

/** Only fields needed for group history and /task survive the boundary between nodes. */
export interface TeamFrame {
  groupId: number;
  updateId: number;
  messageId: number;
  topicId: number | null;
  senderId: number;
  date: number;
  text: string;
  replyTo?: number;
  receipt?: string;
}

export type Delivery = 'accepted' | 'ignored' | 'offline' | 'unknown' | 'duplicate';
export type Deliver = (nodeId: string, frame: TeamFrame) => Promise<Delivery>;

interface Scope { groupId: number; username: string }

function valid(frame: TeamFrame, group: number) {
  const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
  return frame && frame.groupId === group && positive(-group) && positive(frame.senderId) &&
    positive(frame.messageId) && positive(frame.date) && Number.isSafeInteger(frame.updateId) && frame.updateId >= 0 &&
    (frame.topicId === null || positive(frame.topicId)) && (frame.replyTo === undefined || positive(frame.replyTo)) &&
    typeof frame.text === 'string' && frame.text.trim() === frame.text && frame.text.length > 0 && frame.text.length <= 8192 && !/^\d{6}$/.test(frame.text);
}

/** Run only on the current Telegram receiver. Never use a worker ID from the group message. */
export async function routeTeamUpdate(
  scope: Scope, members: Pick<TeamMembers, 'find' | 'all'>, update: { update_id: number; message?: any }, deliver: Deliver,
): Promise<Delivery> {
  const m = update.message;
  if (!m || (m.chat?.type !== 'group' && m.chat?.type !== 'supergroup') ||
      m.from?.is_bot || m.sender_chat || m.via_bot) return 'ignored';
  const text = m.text ?? m.caption;
  if (typeof text !== 'string') return 'ignored';
  const frame: TeamFrame = {
    updateId: update.update_id, groupId: m.chat.id, messageId: m.message_id, senderId: m.from?.id,
    topicId: m.is_topic_message ? m.message_thread_id : null, date: m.date, text: text.trim(),
    replyTo: m.reply_to_message?.forum_topic_created ? undefined : m.reply_to_message?.message_id,
  };
  if (!valid(frame, scope.groupId)) return 'ignored';
  const command = taskRequest(frame.text);
  const send = async (member: TeamMember): Promise<Delivery> => {
    try { return await deliver(member.nodeId, frame); }
    catch { return 'unknown'; } // Lost acknowledgement: do not run the task elsewhere.
  };
  if (command) {
    if (m.forward_origin || (command.target && command.target !== scope.username.toLowerCase())) return 'ignored';
    const owner = members.find(frame.senderId);
    return owner ? send(owner) : 'ignored';
  }
  if (frame.text.startsWith('/')) return 'ignored';
  // Replicate ordinary discussion to team members for local context after a receiver change.
  const deliveries = await Promise.all(members.all().map(send));
  return deliveries.every(status => status === 'accepted') ? 'accepted' : 'unknown';
}

/** The transport must authenticate the receiver before passing a frame here.
 * The worker owns its local engine, unlock state and durable update markers.
 */
export async function acceptTeamFrame(
  scope: Scope, local: Pick<TeamMember, 'telegramId'>, groups: GroupIssues, frame: TeamFrame,
): Promise<Delivery> {
  if (!valid(frame, scope.groupId)) return 'ignored';
  if (!groups.acceptsOwner(scope.groupId, local.telegramId, scope.username)) return 'offline';
  const command = taskRequest(frame.text);
  if (command && (frame.senderId !== local.telegramId ||
      (command.target && command.target !== scope.username.toLowerCase()))) return 'ignored';
  if (!command && frame.text.startsWith('/')) return 'ignored';
  return groups.handle(frame, command);
}
