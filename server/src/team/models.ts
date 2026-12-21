import { randomUUID } from 'node:crypto';
import type WebSocket from 'ws';
import type { Engine } from '../engine.ts';
import { control } from './failover.ts';

export interface BotModel {
  value: string;
  displayName?: string;
  supportedEffortLevels?: string[];
}
export interface BotChoice { model?: string; effort?: string }
interface Button { text: string; callback_data: string }
export interface ModelMenu { text: string; rows?: Button[][] }
const engines = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };
const levels: Record<string, string> = {
  none: 'Без усилия', minimal: 'Минимальное', low: 'Низкое', medium: 'Среднее',
  high: 'Высокое', xhigh: 'Очень высокое', extra: 'Очень высокое',
  max: 'Максимальное', ultra: 'Ультра', persistent: 'Непрерывное',
};
const expired = { text: 'Меню устарело. Откройте /model заново.' };
const unavailable = { text: 'Сервер участника недоступен. Проверьте подключение и версию AI-web.' };
const pageSize = 8;
export const modelCallback = /^model:[a-f0-9-]{36}$/;

// One local Telegram identity per instance. The relay never supplies a model, effort or engine.
export class ModelPicker {
  private actions = new Map<string, () => ModelMenu>();
  private expires = 0;
  private generation = 0;

  reset() {
    this.actions.clear();
    this.generation++;
  }

  async show(engine: Engine, current: BotChoice, load: () => Promise<BotModel[]>, save: (choice: BotChoice) => void,
    action?: string): Promise<ModelMenu> {
    if (action !== undefined) {
      const handle = this.actions.get(action);
      if (!handle || Date.now() >= this.expires) return expired;
      this.actions.clear();
      return handle();
    }
    this.reset();
    const generation = this.generation;
    const models = (await load()).filter(m => typeof m.value === 'string' && !!m.value && m.value !== 'default');
    if (generation !== this.generation) return expired;
    this.expires = Date.now() + 600_000;
    const button = (text: string, handler: () => ModelMenu): Button => {
      const callback_data = 'model:' + randomUUID();
      this.actions.set(callback_data, handler);
      return { text: text.slice(0, 60), callback_data };
    };
    const label = (m: BotModel) => m.displayName || m.value;
    const describe = ({model, effort}: BotChoice) => [engines[engine],
      models.find(m => m.value === model)?.displayName || model || 'модель по умолчанию',
      effort ? levels[effort] || effort : 'усилие по умолчанию'].join(' · ');
    const commit = (choice: BotChoice) => {
      save(choice);
      return { text: 'Сохранено для ваших следующих /task.\n' + describe(choice) + '\nИзменить — /model.' };
    };
    const page = (index: number): ModelMenu => {
      const rows = models.slice(index, index + pageSize).map(m => [button((m.value === current.model ? '✓ ' : '') + label(m), () => {
        const efforts = m.supportedEffortLevels ?? [];
        if (!efforts.length) return commit({ model: m.value });
        const choices = efforts.map(effort => [button(levels[effort] || effort, () => commit({ model: m.value, effort }))]);
        choices.push([button('По умолчанию', () => commit({ model: m.value }))], [button('← К моделям', () => page(index))]);
        return { text: label(m) + '\nВыберите уровень усилия для задач Linear.', rows: choices };
      })]);
      const nav = [];
      if (index) nav.push(button('← Назад', () => page(index - pageSize)));
      if (index + pageSize < models.length) nav.push(button('Далее →', () => page(index + pageSize)));
      if (nav.length) rows.push(nav);
      rows.push([button('Настройки по умолчанию', () => commit({}))]);
      return { text: 'Для ваших /task сейчас выбрано\n' + describe(current) +
        (models.length ? '\n\nВыберите модель. Другие чаты сохранят свои настройки.' : '\nСписок моделей пуст. Проверьте вход в AI-web.'), rows };
    };
    return page(0);
  }
}

// Bind responses to the authenticated worker socket and only relay text and opaque buttons.
export class ModelChannel {
  private pending = new Map<string, { socket: WebSocket; finish: (value: ModelMenu) => void }>();

  request(socket?: WebSocket, action?: string): Promise<ModelMenu> {
    if (!socket || socket.readyState !== 1 || this.pending.size >= 16) return Promise.resolve(unavailable);
    const id = randomUUID();
    return new Promise(resolve => {
      const finish = (value: ModelMenu) => {
        clearTimeout(timer);
        this.pending.delete(id);
        socket.off('close', stop);
        resolve(value);
      };
      const stop = () => finish(unavailable);
      const timer = setTimeout(stop, 15_000);
      this.pending.set(id, { socket, finish });
      socket.once('close', stop);
      control(socket, { op: 'model', id, action });
    });
  }

  receive(socket: WebSocket, id: string, value: ModelMenu) {
    const req = this.pending.get(id);
    if (!req || req.socket !== socket || typeof value?.text !== 'string') return;
    const rows = Array.isArray(value.rows) ? value.rows.slice(0, 16).map(row =>
      Array.isArray(row) ? row.filter(b => typeof b?.text === 'string' && modelCallback.test(b.callback_data))
        .slice(0, 2).map(b => ({ text: b.text.slice(0, 60), callback_data: b.callback_data })) : []
    ).filter(row => row.length) : [];
    req.finish({ text: value.text.slice(0, 1024), rows });
  }
}
