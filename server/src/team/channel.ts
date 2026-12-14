import WebSocket from 'ws';
import type { Delivery, TeamFrame } from './routing.ts';

export const MAX_TEAM_BYTES = 64 * 1024;
type Ack = { id: number; status: Delivery };

/** A dedicated, already authenticated link from the current Telegram receiver to one member.
 * No general RPC or command execution. Disconnect after sending means the outcome is unknown.
 */
export function teamSender(socket: WebSocket, timeoutMs = 5000, onDraft?: (id: number, value: unknown) => void,
  onControl?: (data: any) => void) {
  let seq = 0;
  const pending = new Map<number, (status: Delivery) => void>();
  socket.on('close', () => {
    for (const complete of pending.values()) complete('unknown');
  });
  socket.on('error', () => socket.terminate());
  socket.on('message', (raw, binary) => {
    try {
      if (binary || !Buffer.isBuffer(raw) || raw.length > MAX_TEAM_BYTES) return socket.terminate();
      const ack: Ack & { type?: string; draft?: unknown; data?: unknown } = JSON.parse(raw.toString());
      if (ack.type === 'control' && onControl) return onControl(ack.data);
      if (ack.type === 'draft' && onDraft && Number.isSafeInteger(ack.id)) return onDraft(ack.id, ack.draft);
      if (!['accepted', 'ignored', 'offline', 'unknown', 'duplicate'].includes(ack.status)) return socket.terminate();
      pending.get(ack.id)?.(ack.status);
    } catch { socket.terminate(); }
  });

  return (frame: TeamFrame): Promise<Delivery> => {
    if (socket.readyState !== WebSocket.OPEN) return Promise.resolve('offline');
    if (pending.size >= 64) return Promise.resolve('unknown');
    const id = ++seq;
    const packet = JSON.stringify({ id, frame });
    if (Buffer.byteLength(packet) > MAX_TEAM_BYTES) return Promise.resolve('ignored');
    return new Promise(resolve => {
      const finish = (status: Delivery) => {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        resolve(status);
      };
      const timer = setTimeout(() => finish('unknown'), timeoutMs);
      pending.set(id, finish);
      socket.send(packet, err => { if (err) finish('unknown'); });
    });
  };
}

/** Bind only after verifying the peer and its right to relay updates. */
export function receiveTeamFrames(socket: WebSocket, accept: (frame: TeamFrame) => Promise<Delivery>,
  onControl?: (data: any) => void) {
  socket.on('error', () => socket.terminate());
  socket.on('message', async (raw, binary) => {
    try {
      if (binary || !Buffer.isBuffer(raw) || raw.length > MAX_TEAM_BYTES) return socket.terminate();
      const { id, frame, type, data } = JSON.parse(raw.toString());
      if (type === 'control' && onControl) return onControl(data);
      if (!Number.isSafeInteger(id) || id <= 0) return socket.terminate();
      const status = await accept(frame);
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id, status }));
    } catch { socket.terminate(); }
  });
}
