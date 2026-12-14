import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { AuthService } from './auth.ts';
import type { Config } from './config.ts';
import type { PendingRequest, PermissionDecision, RunnerManager, RunnerState } from './runner.ts';
import type { Engine } from './engine.ts';
import { state } from './state.ts';
import { BotConnection, type TgButton } from './telegram.ts';
import { escapeTg, htmlToPlain, markdownToTelegram } from './tgformat.ts';

/**
 * The chat bot: a separate Telegram bot where every web chat is a topic of the private
 * chat with the bot (Bot API 9.3+). Claude's final message of every turn lands in the
 * chat's topic; writing into a topic sends to that chat, a new topic starts a new chat.
 *
 * Writing is remote control of Claude (often with full access), so it is closed until
 * the user sends a 2FA code and closes again after 12 hours, on /lock, on "end all
 * sessions" and while web logins are locked. Only the paired Telegram account is heard.
 */

const UNLOCK_MS = 12 * 3600_000;
const REVOKE_BUTTON: TgButton[][] = [[{ text: '🚫 Это не я — завершить все сессии', data: 'revoke_all' }]];

const HELP = [
  'Это бот Claude Web.',
  '',
  '• Каждый чат — отдельная тема. Когда Claude заканчивает ответ, он приходит в тему своего чата.',
  '• Написать в тему — отправить сообщение в этот чат. Картинки тоже можно.',
  '• Новая тема — новый чат: бот спросит, в какой папке его начать.',
  '• Чат убран в архив — его тема удаляется. Сам чат остаётся в вебе.',
  '• Если Claude спрашивает разрешение или задаёт вопрос, ответить можно кнопками или сообщением.',
  '• Писать можно после разблокировки: пришлите код из приложения 2FA, и запись откроется на 12 часов.',
  '',
  '/status — что сейчас работает и открыта ли запись',
  '/stop — остановить ответ (в теме чата)',
  '/lock — закрыть запись',
].join('\n');

const COMMANDS = [
  { command: 'status', description: 'Что работает и открыта ли запись' },
  { command: 'stop', description: 'Остановить ответ (в теме чата)' },
  { command: 'lock', description: 'Закрыть запись' },
  { command: 'help', description: 'Как пользоваться ботом' },
];

export interface ImageIn {
  mediaType: string;
  data: string;
}

export type SendResult = 'ok' | 'live' | 'missing';

export interface ChatBotDeps {
  getConfig: () => Config;
  auth: AuthService;
  /** the security bot (login alerts) */
  alert: (html: string, buttons?: TgButton[][]) => void;
  runners: () => RunnerManager;
  chat: (id: string) => { title: string; cwd: string | null } | undefined;
  /** working directories for a chat started from a new topic, most recent first */
  folders: () => { cwd: string; label: string }[];
  send: (id: string, text: string, images: ImageIn[]) => Promise<SendResult>;
  create: (cwd: string, text: string, images: ImageIn[], engine: Engine) => Promise<string>;
  codexConfigured: () => boolean;
  rename: (id: string, title: string) => Promise<void>;
  webUrl: (id: string) => string | undefined;
}

interface Sent {
  id: number;
  html: string;
  /** carries the buttons */
  kb: boolean;
  /** AskUserQuestion: which question this message asks */
  q?: number;
}

interface Prompt {
  key: string;
  sessionId: string;
  req: PendingRequest;
  messages: Sent[];
  /** AskUserQuestion: chosen labels per question, and which questions are settled */
  picks: Record<number, string[]>;
  done: Set<number>;
  outcome?: string;
}

interface Question {
  question: string;
  header?: string;
  options?: { label: string; description?: string }[];
  multiSelect?: boolean;
}

interface NewChat {
  thread: number;
  text: string;
  images: ImageIn[];
  folders: { cwd: string; label: string }[];
  at: number;
  folder?: number;
  creating?: boolean;
}

export class ChatBot {
  private d: ChatBotDeps;
  private session: ChatBotSession;
  private started = false;

  constructor(d: ChatBotDeps) {
    this.d = d;
    this.session = new ChatBotSession(d);
  }

  get enabled() { return this.session.cfg.enabled; }

  syncConfig() {
    if (this.session.cfg.matches(this.d.getConfig().chatBot)) return;
    this.session.stop();
    this.session = new ChatBotSession(this.d);
    if (this.started) this.session.start();
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.session.start();
  }

  onEvent(sessionId: string, event: Record<string, unknown>) { this.session.onEvent(sessionId, event); }
  onRename(sessionId: string, title: string) { this.session.onRename(sessionId, title); }
  onArchive(sessionId: string) { this.session.onArchive(sessionId); }
}

/** Everything queued, in flight, or persisted here belongs to exactly one bot and private chat. */
class ChatBotSession {
  private d: ChatBotDeps;
  readonly cfg: BotConnection;
  private data: typeof state.data.chatBot;
  private timer?: NodeJS.Timeout;
  private queue: Promise<unknown> = Promise.resolve();
  private creating = new Map<string, Promise<number | undefined>>();
  /** topic names we set, to follow chat renames and AI titles */
  private topicTitles = new Map<string, string>();
  /** topics off (no Bot API support / disabled in BotFather): messages go to the main chat, replies route back */
  private replyRoutes = new Map<number, string>();
  private prompts = new Map<string, Prompt>();
  private promptByRequest = new Map<string, string>();
  private newChats = new Map<string, NewChat>();
  /** topics the user created in Telegram: name, and whether Telegram made it up from the first message */
  private topicNames = new Map<number, { name: string; implicit: boolean }>();
  /** chats started from a topic, waiting for their first turn to sync titles */
  private firstTurn = new Map<string, { name: string; implicit: boolean } | undefined>();
  private albums = new Map<string, { msgs: any[]; timer?: NodeJS.Timeout }>();
  private working = new Set<string>();
  private codeFails: number[] = [];
  private strangers = new Map<string, number>();

  constructor(d: ChatBotDeps) {
    this.d = d;
    this.cfg = new BotConnection(d.getConfig().chatBot);
    const bot = this.cfg.botToken.split(':')[0];
    const pairing = this.cfg.enabled
      ? createHash('sha256').update(this.cfg.botToken).update('\0').update(this.cfg.chatId).digest('hex')
      : '';
    const saved = state.data.chatBot;
    if (saved.bot !== bot || (saved.pairing !== undefined && saved.pairing !== pairing)) {
      state.data.chatBot = { bot, pairing, topics: {}, unlockedAt: 0, offset: 0 };
      state.saveNow();
    } else if (bot && saved.pairing === undefined) {
      // Older versions keyed topics only by bot id. Adopt the currently configured recipient once.
      saved.pairing = pairing;
      state.saveNow();
    }
    this.data = state.data.chatBot;
  }

  stop() {
    this.cfg.close();
    clearInterval(this.timer);
    for (const album of this.albums.values()) clearTimeout(album.timer);
  }

  start() {
    if (!this.cfg.enabled) return;
    void this.loop();
    this.timer = setInterval(() => this.tick(), 4500).unref();
  }

  // =====================================================================
  // events from chats
  // =====================================================================

  onEvent(sessionId: string, event: Record<string, unknown>) {
    if (!this.cfg.enabled) return;
    if (event.type === 'runner') this.onRunnerState(sessionId, event.state as RunnerState);
    else if (event.type === 'turn_end') this.onTurnEnd(sessionId, event.result as RunnerState['lastResult'], event.text as string | undefined);
  }

  onRename(sessionId: string, title: string) {
    if (this.cfg.enabled) void this.syncTopicName(sessionId, title);
  }

  /** An archived chat's topic goes away with its messages; if Claude writes there again, a new one opens. */
  onArchive(sessionId: string) {
    if (!this.cfg.enabled) return;
    // queued: a topic still being created for an answer in flight is deleted too
    void this.enqueue(async () => {
      const thread = this.data.topics[sessionId];
      if (!thread) return;
      delete this.data.topics[sessionId];
      this.topicTitles.delete(sessionId);
      state.saveNow();
      await this.call('deleteForumTopic', { chat_id: this.cfg.chatId, message_thread_id: thread }).catch((err) =>
        console.error('chatbot: deleteForumTopic failed:', (err as Error).message),
      );
    });
  }

  private onRunnerState(id: string, st: RunnerState) {
    if (st.status === 'running') this.working.add(id);
    else this.working.delete(id);
    const open = new Set(st.pending.map((p) => p.id));
    for (const req of st.pending) if (!this.promptByRequest.has(req.id)) this.openPrompt(id, req);
    for (const [reqId, key] of this.promptByRequest) {
      if (!open.has(reqId) && this.prompts.get(key)?.sessionId === id) this.closePrompt(key, this.prompts.get(key)!.outcome || 'Запрос закрыт');
    }
  }

  private onTurnEnd(id: string, result: RunnerState['lastResult'], text?: string) {
    this.working.delete(id);
    if (!result) return;
    // the transcript (AI title, custom title) settles a moment after the turn
    setTimeout(() => void this.afterTurn(id), 3000);
    if (result.interrupted) return;
    const body = result.isError ? `⚠️ ${text?.trim() || result.errors?.filter(Boolean).join('\n') || this.d.runners().get(id)?.state.error || 'Ответ завершился с ошибкой'}` : text?.trim();
    if (!body) return;
    const url = this.d.webUrl(id);
    void this.enqueue(() => this.post(id, markdownToTelegram(body), url ? { inline_keyboard: [[{ text: 'Открыть в вебе', url }]] } : undefined));
  }

  private async afterTurn(id: string) {
    if (!this.cfg.enabled) return;
    if (this.firstTurn.has(id)) {
      const topic = this.firstTurn.get(id);
      this.firstTurn.delete(id);
      // the user named the topic: the chat takes that name
      if (topic && !topic.implicit) {
        this.topicTitles.set(id, topic.name);
        await this.d.rename(id, topic.name).catch((err) => console.error('chatbot: chat rename failed:', (err as Error).message));
        return;
      }
    }
    const title = this.d.chat(id)?.title;
    if (title) await this.syncTopicName(id, title);
  }

  private async syncTopicName(id: string, title: string) {
    const thread = this.data.topics[id];
    const name = title.trim().slice(0, 128);
    if (!thread || !name || this.topicTitles.get(id) === name) return;
    this.topicTitles.set(id, name);
    await this.call('editForumTopic', { chat_id: this.cfg.chatId, message_thread_id: thread, name }).catch(() => {});
  }

  private tick() {
    if (!this.cfg.enabled) return;
    for (const id of this.working) {
      const thread = this.data.topics[id];
      if (thread) void this.call('sendChatAction', { chat_id: this.cfg.chatId, message_thread_id: thread, action: 'typing' }).catch(() => {});
    }
    for (const [key, nc] of this.newChats) if (Date.now() - nc.at > 3600_000) this.newChats.delete(key);
  }

  // =====================================================================
  // permission prompts and questions
  // =====================================================================

  private questions(p: Prompt): Question[] {
    const qs = (p.req.input as { questions?: unknown })?.questions;
    return Array.isArray(qs) ? (qs as Question[]) : [];
  }

  private questionKeyboard(p: Prompt, i: number) {
    const q = this.questions(p)[i];
    const picked = p.picks[i] || [];
    const rows = (q?.options || []).map((o, j) => [
      { text: `${picked.includes(o.label) ? '✓ ' : ''}${o.label}`.slice(0, 64), callback_data: `q:${p.key}:${i}:${j}` },
    ]);
    if (q?.multiSelect) rows.push([{ text: 'Готово', callback_data: `q:${p.key}:${i}:done` }]);
    return rows;
  }

  private openPrompt(sessionId: string, req: PendingRequest) {
    const key = shortKey();
    const p: Prompt = { key, sessionId, req, messages: [], picks: {}, done: new Set() };
    this.prompts.set(key, p);
    this.promptByRequest.set(req.id, key);
    void this.enqueue(async () => {
      const input = (req.input || {}) as Record<string, unknown>;
      if (req.toolName === 'AskUserQuestion') {
        const qs = this.questions(p);
        for (let i = 0; i < qs.length; i++) {
          const q = qs[i];
          const html =
            `❓ <b>${escapeTg(q.header || 'Вопрос')}</b>\n${escapeTg(q.question || '')}` +
            (q.options || [])
              .filter((o) => o.description)
              .map((o) => `\n• <b>${escapeTg(o.label)}</b> — ${escapeTg(o.description || '')}`)
              .join('') +
            `\n\n<i>${q.multiSelect ? 'Можно выбрать несколько. ' : ''}Или напишите свой ответ сообщением.</i>`;
          const sent = await this.post(sessionId, [html], { inline_keyboard: this.questionKeyboard(p, i) });
          p.messages.push(...sent.map((s) => ({ ...s, q: i })));
        }
      } else if (req.toolName === 'ExitPlanMode') {
        const chunks = markdownToTelegram(String(input.plan || ''));
        chunks[0] = `📋 <b>План готов</b>\n\n${chunks[0] || ''}`;
        chunks[chunks.length - 1] += '\n\n<i>Или напишите, что поправить в плане.</i>';
        p.messages.push(
          ...(await this.post(sessionId, chunks, {
            inline_keyboard: [
              [{ text: 'Выполнять без подтверждений', callback_data: `p:${key}:bypass` }],
              [{ text: 'Выполнять, спрашивать команды', callback_data: `p:${key}:accept` }],
              [{ text: 'Доработать план', callback_data: `p:${key}:deny` }],
            ],
          })),
        );
      } else {
        const rows = [
          [
            { text: 'Разрешить', callback_data: `p:${key}:allow` },
            { text: 'Запретить', callback_data: `p:${key}:deny` },
          ],
        ];
        if (req.canAlwaysAllow) rows.push([{ text: 'Разрешать всегда', callback_data: `p:${key}:always` }]);
        p.messages.push(...(await this.post(sessionId, [permissionHtml(req)], { inline_keyboard: rows })));
      }
    });
  }

  /** Strips the buttons and notes the outcome; queued after the prompt's own messages. */
  private closePrompt(key: string, outcome: string) {
    const p = this.prompts.get(key);
    if (!p) return;
    this.prompts.delete(key);
    this.promptByRequest.delete(p.req.id);
    p.outcome = outcome;
    void this.enqueue(async () => {
      for (const m of p.messages) {
        if (!m.kb || (m.q !== undefined && p.done.has(m.q))) continue;
        await this.editHtml(m.id, `${m.html}\n\n<b>→ ${escapeTg(outcome)}</b>`);
      }
    });
  }

  private async resolve(p: Prompt, d: PermissionDecision, outcome: string): Promise<boolean> {
    if (!this.unlockedUntil()) return false;
    // set first: respond() emits the runner state, which closes the prompt right away
    p.outcome = outcome;
    const ok = (await this.d.runners().get(p.sessionId)?.respond(p.req.id, d)) ?? false;
    if (!ok) this.closePrompt(p.key, 'Запрос уже закрыт');
    return ok;
  }

  private async settleQuestion(p: Prompt, i: number) {
    p.done.add(i);
    const m = p.messages.find((x) => x.q === i && x.kb);
    if (m) await this.editHtml(m.id, `${m.html}\n\n<b>→ ${escapeTg((p.picks[i] || []).join(', '))}</b>`);
    const qs = this.questions(p);
    if (qs.every((_, k) => p.done.has(k))) {
      const answers = Object.fromEntries(qs.map((q, k) => [q.question, (p.picks[k] || []).join(', ')]));
      await this.resolve(p, { decision: 'allow', answers }, 'Ответы отправлены');
    }
  }

  /** Text written while Claude waits: the answer to its question, or a refusal with a comment. */
  private async answerByText(sessionId: string, text: string): Promise<boolean> {
    const p = [...this.prompts.values()].reverse().find((x) => x.sessionId === sessionId);
    if (!p) return false;
    if (p.req.toolName === 'AskUserQuestion') {
      const i = this.questions(p).findIndex((_, k) => !p.done.has(k));
      if (i < 0) return false;
      p.picks[i] = [text];
      await this.settleQuestion(p, i);
      return true;
    }
    const plan = p.req.toolName === 'ExitPlanMode';
    await this.resolve(p, { decision: 'deny', message: text }, plan ? 'Отправлено на доработку с комментарием' : 'Запрещено с комментарием');
    return true;
  }

  // =====================================================================
  // incoming updates
  // =====================================================================

  private async loop() {
    void this.call('setMyCommands', { commands: COMMANDS }).catch(() => {});
    while (this.cfg.enabled) {
      try {
        const updates: any[] = await this.call(
          'getUpdates',
          { offset: this.data.offset, timeout: 50, allowed_updates: ['message', 'callback_query'] },
          65_000,
        );
        for (const u of updates) {
          if (!this.cfg.enabled) return;
          // at most once: a crash mid-handler must not resend a message to Claude after a restart
          this.data.offset = u.update_id + 1;
          state.saveNow();
          await this.handle(u).catch((err) => console.error('chatbot handler:', err));
        }
      } catch (err) {
        if (this.cfg.signal.aborted) return;
        console.error('chatbot poll:', (err as Error).message);
        await delay(5000, undefined, { signal: this.cfg.signal }).catch(() => {});
      }
    }
  }

  private async handle(u: any) {
    const m = u.message;
    const cq = u.callback_query;
    const from = m?.from || cq?.from;
    const chat = m?.chat || cq?.message?.chat;
    if (chat?.type === 'group' || chat?.type === 'supergroup') return;
    // service messages about topics the bot itself created or renamed come back with the bot as the sender
    if (String(from?.id) === this.cfg.botToken.split(':')[0] && String(chat?.id) === this.cfg.chatId) return;
    if (String(from?.id) !== this.cfg.chatId || String(chat?.id) !== this.cfg.chatId) {
      this.reportStranger(from);
      if (cq) await this.call('answerCallbackQuery', { callback_query_id: cq.id, text: 'Нет доступа' }).catch(() => {});
      return;
    }
    if (cq) return this.onCallback(cq);
    if (!m) return;
    if (m.forum_topic_created) {
      this.topicNames.set(m.message_thread_id, { name: String(m.forum_topic_created.name || ''), implicit: Boolean(m.forum_topic_created.is_name_implicit) });
      return;
    }
    if (m.forum_topic_edited || m.forum_topic_closed || m.forum_topic_reopened || m.pinned_message) return;
    if (m.media_group_id) return this.collectAlbum(m);
    return this.onUserMessage([m]);
  }

  /** An album arrives as separate messages: send it to Claude as one. */
  private collectAlbum(m: any) {
    const key = String(m.media_group_id);
    const a = this.albums.get(key) || { msgs: [] };
    a.msgs.push(m);
    clearTimeout(a.timer);
    a.timer = setTimeout(() => {
      this.albums.delete(key);
      a.msgs.sort((x, y) => x.message_id - y.message_id);
      void this.onUserMessage(a.msgs).catch((err) => console.error('chatbot handler:', err));
    }, 1500);
    this.albums.set(key, a);
  }

  private async onUserMessage(msgs: any[]) {
    if (!this.cfg.enabled) return;
    const m = msgs[0];
    const thread: number | undefined = m.is_topic_message ? m.message_thread_id : undefined;
    const text = msgs
      .map((x) => x.text ?? x.caption ?? '')
      .filter(Boolean)
      .join('\n')
      .trim();
    const command = /^\/([a-z]+)(?:@\w+)?$/i.exec(text)?.[1]?.toLowerCase();
    let sessionId = thread !== undefined ? this.sessionOf(thread) : undefined;
    if (!sessionId && m.reply_to_message?.message_id) sessionId = this.replyRoutes.get(m.reply_to_message.message_id);
    const unlocked = this.unlockedUntil() > 0;
    const replyTo = { reply_parameters: { message_id: m.message_id, allow_sending_without_reply: true } };

    // While writing is open, six digits in a chat are just a message for Claude.
    if (/^\d{6}$/.test(text) && msgs.length === 1 && (!unlocked || !sessionId)) return this.unlock(m, thread, text);
    if (command === 'start' || command === 'help') return void this.say(thread, HELP);
    if (command === 'status') return void this.say(thread, this.statusText());
    if (command === 'lock') {
      this.data.unlockedAt = 0;
      state.saveNow();
      return void this.say(thread, '🔒 Запись закрыта. Чтобы открыть снова, пришлите код 2FA.');
    }
    if (thread === undefined && !sessionId) {
      return void this.say(undefined, 'Пишите в тему нужного чата, а для нового чата создайте новую тему. /help — подробнее.');
    }
    if (!unlocked) return void this.say(thread, '🔒 Запись закрыта. Пришлите код из приложения 2FA — открою на 12 часов.', replyTo);
    if (command === 'stop') {
      if (sessionId) await this.d.runners().get(sessionId)?.interrupt();
      return void this.react(m);
    }
    if (msgs.some((x) => x.voice || x.audio || x.video || x.video_note)) {
      return void this.say(thread, 'Голосовые и видео пока не понимаю — напишите текстом.', replyTo);
    }
    let images: ImageIn[];
    try {
      images = await this.images(msgs);
    } catch (err) {
      return void this.say(thread, `Не удалось взять картинку: ${(err as Error).message}`, replyTo);
    }
    if (!text && !images.length) return void this.say(thread, 'Пока понимаю только текст и картинки.', replyTo);
    if (sessionId && text && !images.length && (await this.answerByText(sessionId, text))) return void this.react(m);
    if (!this.unlockedUntil()) return;
    if (!sessionId) return this.askFolder(thread!, text, images);
    const r = await this.d.send(sessionId, text, images).catch((err) => (err as Error).message);
    if (r === 'ok') return void this.react(m);
    const why =
      r === 'live'
        ? 'Этот чат сейчас открыт в другом процессе Claude (терминал или SSH). Напишите туда или закройте его.'
        : r === 'missing'
          ? 'Чат не найден — возможно, его удалили.'
          : `Не отправилось: ${r}`;
    await this.say(thread, why, replyTo);
  }

  private async onCallback(cq: any) {
    const [kind, key, a, b] = String(cq.data || '').split(':');
    const answer = (text: string) => this.call('answerCallbackQuery', { callback_query_id: cq.id, text: text.slice(0, 190) }).catch(() => {});
    if (!this.unlockedUntil()) return void answer('🔒 Запись закрыта — пришлите боту код 2FA');
    if (kind === 'nc') return this.pickFolder(cq, key, Number(a), answer);
    if (kind === 'ne') {
      if (a !== 'claude' && a !== 'codex') return void answer('?');
      return this.createTopicChat(cq, key, a, answer);
    }
    const p = this.prompts.get(key);
    if (!p) {
      await answer('Запрос уже закрыт');
      await this.call('editMessageReplyMarkup', {
        chat_id: this.cfg.chatId,
        message_id: cq.message?.message_id,
        reply_markup: { inline_keyboard: [] },
      }).catch(() => {});
      return;
    }
    if (kind === 'p') {
      const choices: Record<string, [PermissionDecision, string]> = {
        allow: [{ decision: 'allow' }, 'Разрешено'],
        always: [{ decision: 'allow_always' }, 'Разрешено навсегда'],
        deny: [{ decision: 'deny' }, p.req.toolName === 'ExitPlanMode' ? 'Отправлено на доработку' : 'Запрещено'],
        bypass: [{ decision: 'allow', nextMode: 'bypassPermissions' }, 'План одобрен, выполняю без подтверждений'],
        accept: [{ decision: 'allow', nextMode: 'acceptEdits' }, 'План одобрен, команды буду спрашивать'],
      };
      const c = choices[a];
      if (!c) return void answer('?');
      const ok = await this.resolve(p, c[0], c[1]);
      return void answer(ok ? c[1] : 'Запрос уже закрыт');
    }
    if (kind === 'q') {
      const i = Number(a);
      const q = this.questions(p)[i];
      if (!q || p.done.has(i)) return void answer('Уже отвечено');
      if (b === 'done') {
        if (!(p.picks[i] || []).length) return void answer('Выберите хотя бы один вариант');
      } else {
        const label = q.options?.[Number(b)]?.label;
        if (!label) return void answer('?');
        if (q.multiSelect) {
          const picked = p.picks[i] || [];
          p.picks[i] = picked.includes(label) ? picked.filter((x) => x !== label) : [...picked, label];
          await this.call('editMessageReplyMarkup', {
            chat_id: this.cfg.chatId,
            message_id: cq.message?.message_id,
            reply_markup: { inline_keyboard: this.questionKeyboard(p, i) },
          }).catch(() => {});
          return void answer(p.picks[i].includes(label) ? 'Выбрано' : 'Снято');
        }
        p.picks[i] = [label];
      }
      await answer('Ответ принят');
      await this.settleQuestion(p, i);
    }
  }

  // ---------- 2FA unlock ----------

  private unlockedUntil(): number {
    if (!this.cfg.enabled) return 0;
    const at = this.data.unlockedAt;
    if (!at || at <= this.d.auth.revokedBefore() || this.d.auth.getLock()) return 0;
    const until = at + UNLOCK_MS;
    return until > Date.now() ? until : 0;
  }

  private async unlock(m: any, thread: number | undefined, code: string) {
    // the code stays valid for up to a minute: don't leave it in the chat history
    await this.call('deleteMessage', { chat_id: this.cfg.chatId, message_id: m.message_id }).catch(() => {});
    if (!this.cfg.enabled) return;
    if (this.d.auth.getLock()) {
      return void this.say(thread, 'Вход в Claude Web заблокирован. Разблокировать можно только на сервере: claude-web unlock');
    }
    const now = Date.now();
    this.codeFails = this.codeFails.filter((t) => now - t < 15 * 60_000);
    if (this.codeFails.length >= 5) return void this.say(thread, 'Слишком много неверных кодов. Попробуйте через 15 минут.');
    const r = this.d.auth.checkTotp(code);
    if (r !== 'ok') {
      this.codeFails.push(now);
      if (this.codeFails.length === 5) {
        this.d.alert('⚠️ <b>Чат-бот: 5 неверных кодов 2FA</b>\nЗапись через бота закрыта на 15 минут.', REVOKE_BUTTON);
      }
      return void this.say(thread, r === 'reused' ? 'Этот код уже использован. Дождитесь следующего.' : 'Неверный код.');
    }
    this.codeFails = [];
    this.data.unlockedAt = now;
    state.saveNow();
    console.log('chatbot: writing unlocked for 12 hours');
    await this.say(thread, '🔓 Запись открыта на 12 часов. /lock — закрыть раньше.');
    if (!this.cfg.enabled) return;
    this.d.alert(
      '🔓 <b>Чат-бот: запись открыта на 12 часов</b>\nЕсли это были не вы, нажмите кнопку: бот закроется, а все веб-сессии завершатся.',
      REVOKE_BUTTON,
    );
  }

  // ---------- a new chat from a new topic ----------

  private async askFolder(thread: number, text: string, images: ImageIn[]) {
    if ([...this.newChats.values()].some((nc) => nc.thread === thread)) {
      return void this.say(thread, 'Сначала выберите папку и движок для этого чата — кнопки выше.');
    }
    const folders = this.d.folders().slice(0, 8);
    const key = shortKey();
    this.newChats.set(key, { thread, text, images, folders, at: Date.now() });
    await this.say(thread, 'Новый чат. В какой папке его начать?', {
      reply_markup: { inline_keyboard: folders.map((f, i) => [{ text: f.label.slice(0, 64), callback_data: `nc:${key}:${i}` }]) },
    });
  }

  private async pickFolder(cq: any, key: string, i: number, answer: (t: string) => Promise<unknown>) {
    const nc = this.newChats.get(key);
    const f = nc?.folders[i];
    if (!nc || !f) return void answer('Устарело — напишите в тему ещё раз');
    if (nc.creating) return void answer('Чат уже создаётся');
    nc.folder = i;
    if (!this.d.codexConfigured()) return this.createTopicChat(cq, key, 'claude', answer);
    await answer('Папка выбрана');
    await this.say(nc.thread, 'Какой движок использовать?', {
      reply_markup: { inline_keyboard: [[
        { text: 'Claude', callback_data: `ne:${key}:claude` },
        { text: 'Codex', callback_data: `ne:${key}:codex` },
      ]] },
    });
  }

  private async createTopicChat(cq: any, key: string, engine: Engine, answer: (t: string) => Promise<unknown>) {
    const nc = this.newChats.get(key);
    const f = nc?.folder === undefined ? undefined : nc.folders[nc.folder];
    if (!nc || !f) return void answer('Устарело — напишите в тему ещё раз');
    if (nc.creating) return void answer('Чат уже создаётся');
    nc.creating = true;
    let id: string;
    try {
      id = await this.d.create(f.cwd, nc.text, nc.images, engine);
    } catch (err) {
      nc.creating = false;
      return void answer(`Не получилось: ${(err as Error).message}`);
    }
    if (!this.cfg.enabled) return;
    this.newChats.delete(key);
    this.data.topics[id] = nc.thread;
    state.saveNow();
    this.firstTurn.set(id, this.topicNames.get(nc.thread));
    await answer('Чат создан');
    await this.call('editMessageText', { chat_id: this.cfg.chatId, message_id: cq.message?.message_id, text: `Новый чат в ${f.label} · ${engine === 'codex' ? 'Codex' : 'Claude'}` }).catch(() => {});
  }

  // ---------- helpers ----------

  private sessionOf(thread: number): string | undefined {
    for (const [id, t] of Object.entries(this.data.topics)) if (t === thread) return id;
    return undefined;
  }

  private title(id: string): string {
    return this.d.chat(id)?.title || 'Новый чат';
  }

  private statusText(): string {
    const until = this.unlockedUntil();
    const lines = [until ? `🔓 Запись открыта ещё ${fmtLeft(until - Date.now())}. /lock — закрыть.` : '🔒 Запись закрыта. Пришлите код 2FA, чтобы открыть на 12 часов.'];
    const busy = this.d.runners().all().filter((r) => r.busy);
    lines.push('', busy.length ? 'Сейчас работают:' : 'Сейчас ни один чат не работает.');
    for (const r of busy) lines.push(`• ${this.title(r.sessionId)}${r.state.status === 'requires_action' ? ' — ждёт вашего решения' : ''}`);
    return lines.join('\n');
  }

  private reportStranger(from: any) {
    const id = String(from?.id ?? '?');
    if (Date.now() - (this.strangers.get(id) || 0) < 24 * 3600_000) return;
    this.strangers.set(id, Date.now());
    console.warn(`chatbot: message from an unknown Telegram user ${id}`);
    this.d.alert(
      `⚠️ <b>Чужой пишет вашему чат-боту</b>\nTelegram id: <code>${escapeTg(id)}</code>` +
        (from?.username ? ` (@${escapeTg(String(from.username))})` : '') +
        '\nБот его игнорирует.',
    );
  }

  private async images(msgs: any[]): Promise<ImageIn[]> {
    const out: ImageIn[] = [];
    for (const x of msgs.slice(0, 8)) {
      let fileId: string | undefined;
      let mediaType = 'image/jpeg';
      if (x.photo?.length) fileId = x.photo[x.photo.length - 1].file_id;
      else if (x.document && /^image\/(png|jpeg|gif|webp)$/.test(x.document.mime_type)) {
        fileId = x.document.file_id;
        mediaType = x.document.mime_type;
      }
      if (!fileId) continue;
      const f = await this.call('getFile', { file_id: fileId });
      if (!f?.file_path || f.file_size > 5_000_000) throw new Error('картинка больше 5 МБ');
      const signal = AbortSignal.any([this.cfg.signal, AbortSignal.timeout(30_000)]);
      const res = await fetch(`https://api.telegram.org/file/bot${this.cfg.botToken}/${f.file_path}`, { signal });
      if (!res.ok) throw new Error(`Telegram не отдал файл (${res.status})`);
      out.push({ mediaType, data: Buffer.from(await res.arrayBuffer()).toString('base64') });
    }
    return out;
  }

  // ---------- sending ----------

  private async call(method: string, body: Record<string, unknown>, timeoutMs?: number): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.cfg.call(method, body, timeoutMs);
      } catch (err) {
        const wait = /retry after (\d+)/i.exec((err as Error).message);
        if (!wait || attempt >= 2) throw err;
        await delay((Number(wait[1]) + 1) * 1000, undefined, { signal: this.cfg.signal });
      }
    }
  }

  /** Outgoing messages go one at a time, so a long answer arrives in order. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T | undefined> {
    const p = this.queue.then(() => this.cfg.enabled ? fn() : undefined).catch((err) => {
      if (!this.cfg.signal.aborted) console.error('chatbot send:', (err as Error).message);
      return undefined;
    });
    this.queue = p;
    return p;
  }

  private say(thread: number | undefined, text: string, extra: Record<string, unknown> = {}) {
    return this.enqueue(() =>
      this.call('sendMessage', { chat_id: this.cfg.chatId, message_thread_id: thread, text, link_preview_options: { is_disabled: true }, ...extra }),
    );
  }

  private react(m: any) {
    return this.call('setMessageReaction', {
      chat_id: this.cfg.chatId,
      message_id: m.message_id,
      reaction: [{ type: 'emoji', emoji: '👀' }],
    }).catch(() => {});
  }

  private editHtml(messageId: number, html: string) {
    return this.call('editMessageText', {
      chat_id: this.cfg.chatId,
      message_id: messageId,
      text: html,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    }).catch(() => {});
  }

  /** The chat's topic, created on first use; undefined when topics are unavailable. */
  private topic(id: string): Promise<number | undefined> {
    const known = this.data.topics[id];
    if (known) return Promise.resolve(known);
    let p = this.creating.get(id);
    if (!p) {
      p = (async () => {
        const name = this.title(id).slice(0, 128);
        try {
          const r = await this.call('createForumTopic', { chat_id: this.cfg.chatId, name });
          this.data.topics[id] = r.message_thread_id;
          state.saveNow();
          this.topicTitles.set(id, name);
          return r.message_thread_id as number;
        } catch (err) {
          if (!this.cfg.signal.aborted) console.error('chatbot: createForumTopic failed (are topics enabled in BotFather?):', (err as Error).message);
          return undefined;
        } finally {
          this.creating.delete(id);
        }
      })();
      this.creating.set(id, p);
    }
    return p;
  }

  /** HTML chunks into the chat's topic; the last one carries the buttons. */
  private async post(id: string, chunks: string[], markup?: unknown): Promise<Sent[]> {
    const thread = await this.topic(id);
    const sent: Sent[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const kb = Boolean(markup) && i === chunks.length - 1;
      // without topics everything shares one chat: say which chat this is
      const html = thread === undefined && i === 0 ? `<b>💬 ${escapeTg(this.title(id))}</b>\n\n${chunks[i]}` : chunks[i];
      const m = await this.sendHtml(id, thread, html, kb ? markup : undefined);
      if (!m?.message_id) continue;
      sent.push({ id: m.message_id, html, kb });
      if (thread === undefined) {
        this.replyRoutes.set(m.message_id, id);
        if (this.replyRoutes.size > 1000) this.replyRoutes.delete(this.replyRoutes.keys().next().value!);
      }
    }
    return sent;
  }

  private async sendHtml(id: string, thread: number | undefined, html: string, markup?: unknown): Promise<any> {
    const body: Record<string, unknown> = {
      chat_id: this.cfg.chatId,
      message_thread_id: thread,
      text: html,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: markup,
    };
    try {
      return await this.call('sendMessage', body);
    } catch (err) {
      const msg = (err as Error).message;
      if (thread !== undefined && /thread not found/i.test(msg)) {
        // the topic was deleted in Telegram: open a new one
        if (this.data.topics[id] === thread) {
          delete this.data.topics[id];
          state.saveNow();
        }
        return this.call('sendMessage', { ...body, message_thread_id: await this.topic(id) });
      }
      if (/parse entities|start tag|end tag/i.test(msg)) return this.call('sendMessage', { ...body, parse_mode: undefined, text: htmlToPlain(html) });
      if (markup && /button/i.test(msg)) return this.call('sendMessage', { ...body, reply_markup: undefined });
      throw err;
    }
  }
}

function permissionHtml(req: PendingRequest): string {
  const i = (req.input || {}) as Record<string, unknown>;
  const s = (v: unknown, n = 1500) => String(v ?? '').slice(0, n);
  let preview: string;
  if (req.toolName === 'Bash') preview = s(i.command, 2500);
  else if (req.toolName === 'Edit') {
    const files = Array.isArray(i.files) ? i.files as { path?: string; move_path?: string }[] : [];
    const paths = files.map((f) => `${s(f.path)}${f.move_path ? ` → ${s(f.move_path)}` : ''}`).join('\n');
    preview = `${paths || s(i.file_path)}\n\n— было —\n${s(i.old_string, 1000)}\n\n— стало —\n${s(i.new_string, 1000)}`;
  }
  else if (req.toolName === 'Write') preview = `${s(i.file_path)}\n\n${s(i.content)}`;
  else preview = JSON.stringify(i, null, 2).slice(0, 2500);
  return (
    `🔐 <b>${escapeTg(req.title || `Разрешить ${req.displayName || req.toolName}?`)}</b>` +
    (req.description ? `\n${escapeTg(req.description)}` : '') +
    `\n<pre>${escapeTg(preview)}</pre>\n<i>Или напишите, что сделать вместо этого — это будет отказ с комментарием.</i>`
  );
}

function shortKey(): string {
  return randomBytes(6).toString('base64url');
}

function fmtLeft(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  const h = Math.floor(min / 60);
  return h ? `${h} ч ${min % 60} мин` : `${min} мин`;
}
