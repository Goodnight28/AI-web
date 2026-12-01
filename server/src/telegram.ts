import { setTimeout as delay } from 'node:timers/promises';
import type { Config } from './config.ts';

export interface TgButton {
  text: string;
  data: string;
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export async function tgCall(token: string, method: string, body: unknown, timeoutMs = 15_000, signal?: AbortSignal): Promise<any> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const json: any = await res.json().catch(() => ({}));
  if (!json.ok) throw new Error(`telegram ${method}: ${json.description || res.status}`);
  return json.result;
}

/** An immutable recipient for a bot's requests. Replacing the pairing cancels requests in flight. */
export class BotConnection {
  readonly botToken: string;
  readonly chatId: string;
  private controller = new AbortController();

  constructor({ botToken, chatId }: Config['telegram']) {
    this.botToken = botToken;
    this.chatId = chatId;
  }

  get signal() { return this.controller.signal; }
  get enabled() { return Boolean(this.botToken && this.chatId) && !this.signal.aborted; }

  matches(next: Config['telegram']) {
    return this.botToken === next.botToken && this.chatId === next.chatId;
  }

  close() { this.controller.abort(); }

  async call(method: string, body: unknown, timeoutMs?: number): Promise<any> {
    this.signal.throwIfAborted();
    const result = await tgCall(this.botToken, method, body, timeoutMs, this.signal);
    this.signal.throwIfAborted();
    return result;
  }
}

type ActionHandler = (action: string) => Promise<string>;

/**
 * Login notifications plus the "it wasn't me" buttons. Only callbacks from the
 * paired chat are honoured; unlocking is deliberately impossible from Telegram.
 */
export class Telegram {
  private getConfig: () => Config;
  private onAction: ActionHandler;
  private polling = false;
  private connection: BotConnection;

  constructor(getConfig: () => Config, onAction: ActionHandler) {
    this.getConfig = getConfig;
    this.onAction = onAction;
    this.connection = new BotConnection(getConfig().telegram);
  }

  get enabled(): boolean {
    return this.connection.enabled;
  }

  syncConfig() {
    const next = this.getConfig().telegram;
    if (this.connection.matches(next)) return;
    this.connection.close();
    this.connection = new BotConnection(next);
    if (this.polling && this.enabled) void this.loop(this.connection);
  }

  async notify(html: string, buttons: TgButton[][] = []): Promise<void> {
    if (!this.enabled) return;
    const connection = this.connection;
    try {
      await connection.call('sendMessage', {
        chat_id: connection.chatId,
        text: html,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: buttons.length
          ? { inline_keyboard: buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.data }))) }
          : undefined,
      });
    } catch (err) {
      if (!connection.signal.aborted) console.error('telegram notify failed:', (err as Error).message);
    }
  }

  start() {
    if (this.polling) return;
    this.polling = true;
    if (this.enabled) void this.loop(this.connection);
  }

  private async loop(connection: BotConnection) {
    let offset = 0;
    while (connection.enabled) {
      try {
        const updates: any[] = await connection.call(
          'getUpdates',
          { offset, timeout: 50, allowed_updates: ['callback_query', 'message'] },
          65_000,
        );
        for (const u of updates) {
          if (!connection.enabled) return;
          offset = u.update_id + 1;
          await this.handle(u, connection).catch((err) => {
            if (!connection.signal.aborted) console.error('telegram handler:', err);
          });
        }
      } catch (err) {
        if (connection.signal.aborted) return;
        console.error('telegram poll:', (err as Error).message);
        await delay(5000, undefined, { signal: connection.signal }).catch(() => {});
      }
    }
  }

  private async handle(u: any, connection: BotConnection) {
    const { chatId } = connection;
    const cq = u.callback_query;
    if (cq) {
      const fromOk = String(cq.from?.id) === String(chatId) && String(cq.message?.chat?.id) === String(chatId);
      if (!fromOk) {
        await connection.call('answerCallbackQuery', { callback_query_id: cq.id, text: 'Нет доступа' }).catch(() => {});
        return;
      }
      const result = await this.onAction(String(cq.data));
      await connection.call('answerCallbackQuery', { callback_query_id: cq.id, text: result.slice(0, 190) }).catch(() => {});
      const original = cq.message?.text ? escapeHtml(cq.message.text) : '';
      await connection.call('editMessageText', {
        chat_id: chatId,
        message_id: cq.message.message_id,
        text: `${original}\n\n<b>→ ${escapeHtml(result)}</b>`,
        parse_mode: 'HTML',
      }).catch(() => {});
      return;
    }
    const msg = u.message;
    if (msg && String(msg.chat?.id) === String(chatId) && typeof msg.text === 'string') {
      const cmd = msg.text.trim().split(/\s+/)[0];
      const map: Record<string, string> = { '/revoke': 'revoke_all', '/lock': 'lock', '/status': 'status' };
      if (map[cmd]) {
        const result = await this.onAction(map[cmd]);
        await connection.call('sendMessage', { chat_id: chatId, text: result });
      } else {
        await connection.call('sendMessage', {
          chat_id: chatId,
          text: 'Команды:\n/status — активные сессии\n/revoke — завершить все сессии\n/lock — завершить сессии и заблокировать вход',
        });
      }
    }
  }
}
