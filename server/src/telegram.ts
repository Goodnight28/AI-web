import type { Config } from './config.ts';

export interface TgButton {
  text: string;
  data: string;
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export async function tgCall(token: string, method: string, body: unknown, timeoutMs = 15_000): Promise<any> {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!json.ok) throw new Error(`telegram ${method}: ${json.description || res.status}`);
  return json.result;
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
  private offset = 0;

  constructor(getConfig: () => Config, onAction: ActionHandler) {
    this.getConfig = getConfig;
    this.onAction = onAction;
  }

  get enabled(): boolean {
    const t = this.getConfig().telegram;
    return Boolean(t.botToken && t.chatId);
  }

  async notify(html: string, buttons: TgButton[][] = []): Promise<void> {
    if (!this.enabled) return;
    const { botToken, chatId } = this.getConfig().telegram;
    try {
      await tgCall(botToken, 'sendMessage', {
        chat_id: chatId,
        text: html,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: buttons.length
          ? { inline_keyboard: buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.data }))) }
          : undefined,
      });
    } catch (err) {
      console.error('telegram notify failed:', (err as Error).message);
    }
  }

  start() {
    if (this.polling) return;
    this.polling = true;
    void this.loop();
  }

  private async loop() {
    while (this.polling) {
      if (!this.enabled) {
        await sleep(10_000);
        continue;
      }
      const { botToken } = this.getConfig().telegram;
      try {
        const updates: any[] = await tgCall(
          botToken,
          'getUpdates',
          { offset: this.offset, timeout: 50, allowed_updates: ['callback_query', 'message'] },
          65_000,
        );
        for (const u of updates) {
          this.offset = u.update_id + 1;
          await this.handle(u).catch((err) => console.error('telegram handler:', err));
        }
      } catch (err) {
        console.error('telegram poll:', (err as Error).message);
        await sleep(5_000);
      }
    }
  }

  private async handle(u: any) {
    const { botToken, chatId } = this.getConfig().telegram;
    const cq = u.callback_query;
    if (cq) {
      const fromOk = String(cq.from?.id) === String(chatId) && String(cq.message?.chat?.id) === String(chatId);
      if (!fromOk) {
        await tgCall(botToken, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'Нет доступа' }).catch(() => {});
        return;
      }
      const result = await this.onAction(String(cq.data));
      await tgCall(botToken, 'answerCallbackQuery', { callback_query_id: cq.id, text: result.slice(0, 190) }).catch(() => {});
      const original = cq.message?.text ? escapeHtml(cq.message.text) : '';
      await tgCall(botToken, 'editMessageText', {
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
        await tgCall(botToken, 'sendMessage', { chat_id: chatId, text: result });
      } else {
        await tgCall(botToken, 'sendMessage', {
          chat_id: chatId,
          text: 'Команды:\n/status — активные сессии\n/revoke — завершить все сессии\n/lock — завершить сессии и заблокировать вход',
        });
      }
    }
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
