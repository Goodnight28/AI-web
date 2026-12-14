import type { tgCall } from '../telegram.ts';

const modelCommand = { command: 'model', description: 'Выбрать модель и уровень усилия для своих задач Linear' };
const privateCommands = [modelCommand, { command: 'start', description: 'Узнать свой Telegram ID для приглашения' }];
const setupCommands = [{ command: 'team', description: 'Подключить эту группу к AI-web (для создателя команды)' }];
const groupCommands = [
  { command: 'task', description: 'Создать задачу в Linear по обсуждению или ответу на сообщение' },
  modelCommand,
  { command: 'help', description: 'Как создать задачу и указать контекст' },
];

// Only the primary owns Telegram's persistent menu. Serialize changes within each
// scope, so a late setup request cannot undo a cancellation or a completed move.
export class TeamCommands {
  private scopes = new Map<string, { applied?: boolean; busy?: boolean; retry?: number }>();

  update(call: typeof tgCall, token: string, signal: AbortSignal, groupId: number, setup: boolean) {
    const sync = (type: string, commands: typeof groupCommands, chat_id?: number) => {
      const key = chat_id ? String(chat_id) : type;
      const state = this.scopes.get(key) ?? {};
      const enabled = commands.length > 0;
      if (state.busy || state.applied === enabled || (state.retry ?? 0) > Date.now()) return;
      this.scopes.set(key, state);
      state.busy = true;
      const scope = { type, chat_id };
      void call(token, enabled ? 'setMyCommands' : 'deleteMyCommands',
        enabled ? { scope, commands } : { scope }, 10_000, signal).then(() => {
          state.applied = enabled;
          if (chat_id && !enabled) this.scopes.delete(key);
        }).catch(() => { state.retry = Date.now() + 60_000; })
        .finally(() => { state.busy = false; });
    };
    sync('all_private_chats', privateCommands);
    sync('all_group_chats', setup ? setupCommands : []);
    if (groupId) sync('chat', groupCommands, groupId);
    for (const key of this.scopes.keys()) {
      if (Number(key) < 0 && Number(key) !== groupId) sync('chat', [], Number(key));
    }
  }
}
