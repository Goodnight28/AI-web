import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import QRCode from 'qrcode';
import {
  AUTH_FILE,
  LOCK_FILE,
  REVOKE_FILE,
  STATE_FILE,
  checkTelegramRole,
  ensureDirs,
  loadConfig,
  readJson,
  saveConfig,
  saveTelegramBinding,
  writeJsonSync,
} from './config.ts';
import { controlCall } from './control-cli.ts';
import { generateTotpSecret, hashPassword, otpauthUri, totpAt, currentStep } from './crypto.ts';
import { tgCall } from './telegram.ts';
import type { AuthFile } from './auth.ts';
import { scheduleCli } from './schedule-cli.ts';
import { browserCli } from './browser-cli.ts';
import { computerCli } from './computer/cli.ts';
import { createFirstAccount } from './first-account.ts';
import { readInstalledVersionMeta, type UpdateStatus } from './updater.ts';

// Made on the first question: `schedule` reads its prompt from stdin.
let rlInstance: readline.Interface | null = null;
let muted = false;
function rl(): readline.Interface {
  if (rlInstance) return rlInstance;
  const output = new Writable({
    write(chunk, _encoding, callback) {
      if (!muted) process.stdout.write(chunk);
      callback();
    },
  });
  Object.defineProperty(output, 'columns', { get: () => process.stdout.columns });
  const resize = () => output.emit('resize');
  const r = readline.createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  process.stdout.on('resize', resize);
  r.once('close', () => process.stdout.off('resize', resize));
  return (rlInstance = r);
}

function ask(q: string, def?: string): Promise<string> {
  return new Promise((resolve) =>
    rl().question(def ? `${q} [${def}]: ` : `${q}: `, (a) => resolve(a.trim() || def || '')),
  );
}

async function askHidden(q: string): Promise<string> {
  process.stdout.write(`${q}: `);
  muted = true;
  try {
    return await new Promise<string>((resolve) => rl().question('', resolve));
  } finally {
    muted = false;
    process.stdout.write('\n');
  }
}

async function askPassword(): Promise<string> {
  for (;;) {
    const p1 = await askHidden('Пароль (минимум 12 символов)');
    if (p1.length < 12) {
      console.log('Слишком короткий.');
      continue;
    }
    const p2 = await askHidden('Повторите пароль');
    if (p1 !== p2) {
      console.log('Не совпадают, ещё раз.');
      continue;
    }
    return p1;
  }
}

async function setupTotp(username: string): Promise<string> {
  const secret = generateTotpSecret();
  const uri = otpauthUri(secret, username, 'Claude Web');
  console.log('\nОтсканируйте QR-код в приложении-аутентификаторе (Google Authenticator, 1Password, Aegis…):\n');
  console.log(await QRCode.toString(uri, { type: 'terminal', small: true }));
  console.log(`Или введите секрет вручную: ${secret}\n`);
  for (;;) {
    const code = await ask('Введите 6-значный код из приложения для проверки');
    const step = currentStep();
    if ([step - 1, step, step + 1].some((s) => totpAt(secret, s) === code)) return secret;
    console.log('Код не подошёл — проверьте время на телефоне и попробуйте снова.');
  }
}

function writeAuth(a: AuthFile) {
  ensureDirs();
  writeJsonSync(AUTH_FILE, a);
  fs.chmodSync(AUTH_FILE, 0o600);
}

function revokeAll() {
  ensureDirs();
  fs.writeFileSync(REVOKE_FILE, String(Date.now()), { mode: 0o600 });
}

/** Waits for a one-time code in a private chat with the bot; returns that message. */
async function waitForPairCode(token: string, username: string): Promise<any | null> {
  const pairCode = String(Math.floor(100000 + Math.random() * 900000));
  console.log(`\nОткройте https://t.me/${username} и отправьте боту сообщение:  ${pairCode}`);
  console.log('Жду сообщение (до 3 минут)…  Если сервис claude-web запущен и уже использует этого бота, остановите его на время.');
  let offset = 0;
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    let updates: any[] = [];
    try {
      updates = await tgCall(token, 'getUpdates', { offset, timeout: 25, allowed_updates: ['message'] }, 35_000);
    } catch (err) {
      console.log(`Ошибка getUpdates: ${(err as Error).message}`);
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    for (const u of updates) {
      offset = u.update_id + 1;
      const m = u.message;
      if (m?.chat?.type === 'private' && String(m.text || '').trim() === pairCode) {
        await tgCall(token, 'getUpdates', { offset, timeout: 0 }).catch(() => {});
        return m;
      }
    }
  }
  return null;
}

async function askBotToken(): Promise<{ token: string; me: any } | null> {
  const token = await askHidden('Токен бота');
  try {
    return { token, me: await tgCall(token, 'getMe', {}) };
  } catch (err) {
    console.log(`Токен не подошёл: ${(err as Error).message}`);
    return null;
  }
}

async function telegramSetup() {
  console.log('\n1. Откройте @BotFather в Telegram, отправьте /newbot и получите токен.');
  const bot = await askBotToken();
  if (!bot) return;
  checkTelegramRole(loadConfig(), 'telegram', bot.token);
  const m = await waitForPairCode(bot.token, bot.me.username);
  if (!m) return console.log('Не дождался кода. Запустите `claude-web telegram` ещё раз.');
  saveTelegramBinding('telegram', { botToken: bot.token, chatId: String(m.chat.id), username: bot.me.username });
  await tgCall(bot.token, 'sendMessage', {
    chat_id: m.chat.id,
    text: '✅ Бот привязан к Claude Web. Сюда будут приходить уведомления о входах.',
  });
  console.log(`Готово: привязан чат ${m.chat.id} (${m.from?.username || m.from?.first_name || ''}).`);
}

async function chatbotSetup() {
  console.log('\nЧат-бот: сюда приходят ответы Claude, отсюда можно писать в чаты. Нужен отдельный бот, не тот, что для входов.');
  console.log('1. В @BotFather отправьте /newbot и получите токен.');
  console.log('2. Там же, в настройках бота (Mini App @BotFather), включите темы (Threaded Mode): каждый чат станет отдельной темой.');
  const bot = await askBotToken();
  if (!bot) return;
  checkTelegramRole(loadConfig(), 'chatBot', bot.token);
  if (!bot.me.has_topics_enabled) {
    console.log('⚠ У бота не включены темы. Без них всё пойдёт в один чат с подписью, какой это чат. Включить можно и позже.');
  }
  const m = await waitForPairCode(bot.token, bot.me.username);
  if (!m) return console.log('Не дождался кода. Запустите `claude-web chatbot` ещё раз.');
  saveTelegramBinding('chatBot', { botToken: bot.token, chatId: String(m.chat.id), username: bot.me.username });
  await tgCall(bot.token, 'sendMessage', {
    chat_id: m.chat.id,
    text:
      '✅ Бот привязан к Claude Web. Ответы Claude будут приходить сюда, каждый чат — в свою тему.\n\n' +
      'Чтобы писать в чаты, пришлите код из приложения 2FA: запись откроется на 12 часов. /help — подробнее.',
  });
  console.log(`Готово: привязан чат ${m.chat.id} (${m.from?.username || m.from?.first_name || ''}). Сервис подхватит бота сам за 10 секунд.`);
}

async function main() {
  const cmd = process.argv[2];
  switch (cmd) {
    case 'setup-first': {
      if (process.stdin.isTTY) throw new Error('Первичная настройка запускается мастером AI-web.');
      if (await createFirstAccount(process.stdin) === 'exists') {
        console.error('Учётная запись уже настроена.');
        process.exitCode = 3;
      }
      break;
    }
    case 'setup': {
      const cfg = loadConfig();
      console.log('Настройка Claude Web\n');
      const username = await ask('Логин', readJson<AuthFile | null>(AUTH_FILE, null)?.username || 'admin');
      const password = await askPassword();
      const totpSecret = await setupTotp(username);
      writeAuth({ username, passwordHash: await hashPassword(password), totpSecret });
      revokeAll();
      const origin = await ask('Адрес сайта (как вы будете открывать его в браузере)', cfg.publicOrigins[0]);
      saveConfig({ ...loadConfig(), publicOrigins: [origin.replace(/\/+$/, '')] });
      console.log('\n✔ Логин, пароль и 2FA сохранены.');
      if (!cfg.telegram.botToken && (await ask('Настроить уведомления в Telegram сейчас? (y/n)', 'y')).toLowerCase().startsWith('y')) {
        await telegramSetup();
      }
      console.log('\nПерезапустите сервис: systemctl --user restart claude-web');
      break;
    }
    case 'passwd': {
      const a = readJson<AuthFile | null>(AUTH_FILE, null);
      if (!a) throw new Error('Сначала выполните claude-web setup');
      writeAuth({ ...a, passwordHash: await hashPassword(await askPassword()) });
      revokeAll();
      console.log('✔ Пароль изменён, все сессии завершены.');
      break;
    }
    case 'totp': {
      const a = readJson<AuthFile | null>(AUTH_FILE, null);
      if (!a) throw new Error('Сначала выполните claude-web setup');
      writeAuth({ ...a, totpSecret: await setupTotp(a.username) });
      revokeAll();
      console.log('✔ 2FA перевыпущена, все сессии завершены.');
      break;
    }
    case 'telegram':
      await telegramSetup();
      break;
    case 'chatbot':
      await chatbotSetup();
      break;
    case 'unlock':
      fs.rmSync(LOCK_FILE, { force: true });
      console.log('✔ Вход разблокирован.');
      break;
    case 'revoke-all':
      revokeAll();
      console.log('✔ Все веб-сессии завершены.');
      break;
    case 'restart': {
      if (process.argv[3] === '--now') {
        execFileSync('systemctl', ['--user', 'restart', 'claude-web'], { stdio: 'inherit' });
        break;
      }
      const pid = Number(execFileSync('systemctl', ['--user', 'show', '-p', 'MainPID', '--value', 'claude-web'], { encoding: 'utf8' }).trim());
      if (!pid) throw new Error('Сервис не запущен: systemctl --user start claude-web');
      process.kill(pid, 'SIGUSR2');
      console.log('✔ Сервис перезапустится, как только Claude допишет текущие ответы.');
      break;
    }
    case 'schedule':
      await scheduleCli(process.argv.slice(3));
      break;
    case 'computer':
      await computerCli(process.argv.slice(3));
      break;
    case 'browser':
      await browserCli(process.argv.slice(3));
      break;
    case 'update': {
      const args = new Set(process.argv.slice(3));
      const checkOnly = args.has('--check');
      const immediate = args.has('--now');
      const checked = await controlCall<UpdateStatus>('POST', '/updates/check', { autoApply: false }, 30_000);
      if (checked.phase === 'error') {
        throw new Error(checked.error || 'Не удалось проверить обновления');
      }
      if (!checked.availableVersion) {
        console.log(`✔ Установлена актуальная версия AI-web v${checked.currentVersion}.`);
        break;
      }
      console.log(`Доступно обновление: v${checked.currentVersion} → v${checked.availableVersion}`);
      if (checked.availableSummary) console.log(`Что нового: ${checked.availableSummary}`);
      if (checkOnly) break;
      const result = await controlCall<UpdateStatus>('POST', '/updates/install', { immediate }, 240_000);
      if (result.phase === 'error') {
        throw new Error(result.error || 'Не удалось установить обновление');
      }
      if (result.phase === 'waiting_idle') {
        console.log(`✔ Обновление v${checked.availableVersion} подготовлено и применится сразу после завершения активных ответов.`);
      } else {
        console.log(`✔ Обновление v${checked.availableVersion} установлено, сервис перезапускается.`);
      }
      break;
    }
    case 'status': {
      const cfg = loadConfig();
      const a = readJson<AuthFile | null>(AUTH_FILE, null);
      const st = readJson<any>(STATE_FILE, {});
      const lock = readJson<any>(LOCK_FILE, null);
      const ver = readInstalledVersionMeta(path.resolve(import.meta.dirname, '..', '..'));
      console.log(`Версия:         v${ver.version}${ver.commit ? ` (${ver.commit})` : ''} · автообновление: ${cfg.updates.autoUpdate ? 'вкл' : 'выкл'}`);
      console.log(`Логин:          ${a?.username || '— (не настроено)'}`);
      console.log(`Адрес:          ${cfg.publicOrigins.join(', ') || '—'}`);
      console.log(`Слушает:        ${cfg.host}:${cfg.port}`);
      console.log(`IP allowlist:   ${cfg.disableIpAllowlist ? 'ВЫКЛЮЧЕН' : cfg.ipAllowlistFile}`);
      try {
        console.log(`                ${fs.readFileSync(cfg.ipAllowlistFile, 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('#')).join(', ')}`);
      } catch {
        console.log('                (файл не найден — вход будет невозможен)');
      }
      console.log(`Telegram:       ${cfg.telegram.chatId ? `чат ${cfg.telegram.chatId}` : 'не настроен'}`);
      console.log(`Блокировка:     ${lock ? `да (${lock.reason})` : 'нет'}`);
      console.log(`Веб-сессий:     ${Object.keys(st.webSessions || {}).length}`);
      break;
    }
    default:
      console.log(`claude-web <команда>

  setup        логин, пароль, 2FA, адрес сайта, Telegram
  passwd       сменить пароль (завершает все сессии)
  totp         перевыпустить 2FA (завершает все сессии)
  telegram     привязать Telegram-бота для уведомлений
  chatbot      привязать отдельного бота для чатов: ответы Claude в темах, ответы из Telegram
  unlock       снять блокировку входа
  revoke-all   завершить все веб-сессии
  restart      перезапустить сервис, когда Claude допишет ответы (--now — сразу)
  update       проверить и установить обновление (--check — только проверить, --now — без ожидания)
  schedule     запланированные задачи: list, show, add, edit, on, off, run, rm (claude-web schedule help)
  browser      отдельный Chromium для агента (claude-web browser help)
  status       текущее состояние`);
  }
}

main()
  .catch((err) => {
    console.error(`Ошибка: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(() => rlInstance?.close());
