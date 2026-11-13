import { AGENT_BROWSER_PAGE_METHODS } from './agent-browser.ts';
import { controlCall } from './control-cli.ts';

const HELP = `claude-web browser <команда>

  chats                        найти активные чаты в текущей рабочей папке
  open <chat-id> [url]          открыть отдельный Chromium, который виден в чате
  cdp <chat-id> <method> [JSON] выполнить команду Chromium в открытой вкладке
  close <chat-id>               закрыть Chromium

Команды Chromium:
  ${[...AGENT_BROWSER_PAGE_METHODS, 'Target.getTargets', 'Target.activateTarget'].join('\n  ')}

Примеры:
  claude-web browser open <chat-id> https://example.com
  claude-web browser cdp <chat-id> Runtime.evaluate '{"expression":"document.body.innerText"}'
  claude-web browser cdp <chat-id> Runtime.evaluate '{"expression":"document.querySelector(\\"button\\").click()"}'
`;

export async function browserCli(args: string[]) {
  const [action, id, value, json, ...rest] = args;
  if (!action || action === 'help' || action === '--help') return console.log(HELP);
  const base = '/api/agent-browser';
  if (action === 'chats' && !id) {
    const result = await controlCall('GET', `${base}/chats?cwd=${encodeURIComponent(process.cwd())}`, undefined, 10_000);
    return console.log(JSON.stringify(result, null, 2));
  }
  if (!id || !/^[0-9a-f-]{36}$/.test(id)) throw new Error('Укажите полный ID чата: claude-web browser chats');
  let body: Record<string, unknown>;
  if (action === 'open' && !json) body = value ? { url: value } : {};
  else if (action === 'close' && !value) body = {};
  else if (action === 'cdp' && value && !rest.length) {
    let params: unknown;
    try { params = json ? JSON.parse(json) : {}; }
    catch { throw new Error('Параметры команды Chromium должны быть объектом JSON'); }
    body = { method: value, params };
  } else throw new Error('Неизвестная команда или параметры: claude-web browser help');
  const result = await controlCall('POST', `${base}/${id}/${action}`, body, 35_000);
  console.log(JSON.stringify(result, null, 2));
}
