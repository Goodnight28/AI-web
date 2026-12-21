import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppServer } from './appserver.ts';
import { CodexAccount, fastTierOf, formatCodexModelName, modelInfoOf, modelContextWindows, type CodexAccountEvent } from './account.ts';

const FAKE = path.join(import.meta.dirname, 'fake-appserver.ts');

test('стандартное окно берётся из каталога модели с учётом доступного процента', () => {
  assert.deepEqual(modelContextWindows({ models: [
    { slug: 'gpt-6.1-sol', context_window: 500_000, max_context_window: 872_000, effective_context_window_percent: 95 },
    { slug: 'gpt-6-astra', context_window: 272_000, effective_context_window_percent: 95 },
    { slug: 'invalid', context_window: -1 },
  ] }), { 'gpt-6.1-sol': 475_000, 'gpt-6-astra': 258_400 });
  assert.deepEqual(modelContextWindows({}), {});
});

async function setup(steps: unknown[], contextWindows?: () => Record<string, number>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-acc-'));
  const scenario = path.join(dir, 's.json');
  const log = path.join(dir, 'log.jsonl');
  fs.writeFileSync(scenario, JSON.stringify(steps));
  const srv = new AppServer({ codexPath: process.execPath, codexHome: dir, args: [FAKE, scenario], env: { FAKE_APPSERVER_LOG: log } });
  await srv.start();
  const acc = new CodexAccount(() => srv, () => true, contextWindows);
  acc.sync();
  const events: CodexAccountEvent[] = [];
  acc.onEvent((e) => events.push(e));
  const sent = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const done = () => {
    acc.stop();
    srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { srv, acc, events, sent, done };
}

async function waitFor(cond: () => boolean, what: string, ms = 8000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`не дождались: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const win = (usedPercent: number, resetsAt: number | null = null, windowDurationMins: number | null = null) => ({ usedPercent, resetsAt, windowDurationMins });
const snap = (o: Record<string, unknown>) => ({ limitId: null, limitName: null, normalModelSlug: null, primary: null, secondary: null, credits: null, individualLimit: null, spendControlReached: null, planType: null, rateLimitReachedType: null, ...o });
const model = (o: Record<string, unknown>) => ({
  id: 'm', model: 'm', displayName: 'M', description: 'd', hidden: false, supportedReasoningEfforts: [], additionalSpeedTiers: [], serviceTiers: [], ...o,
});

test('status без входа: loggedIn=false, installed из колбэка, без app-server ничего не запрашивается', async () => {
  const { acc, done } = await setup([{ expect: { method: 'account/read' }, reply: { result: { account: null, requiresOpenaiAuth: true } } }]);
  try {
    assert.deepEqual(await acc.status(), { installed: true, loggedIn: false });
  } finally {
    done();
  }
  const none = new CodexAccount(() => null, () => false);
  assert.deepEqual(await none.status(), { installed: false, loggedIn: false });
  assert.equal(await none.rateLimits(), null);
  await assert.rejects(none.startLogin(), /Codex не запущен/);
  await assert.rejects(none.models(), /Codex не запущен/);
});

test('status с подпиской: тариф из account/read; ошибка запроса — не вход', async () => {
  const { acc, done } = await setup([
    { expect: { method: 'account/read' }, reply: { result: { account: { type: 'chatgpt', email: 'a@b', planType: 'plus' }, requiresOpenaiAuth: true } } },
    { expect: { method: 'account/read' }, reply: { error: { code: -1, message: 'boom' } } },
  ]);
  const err = mock.method(console, 'error', () => {});
  try {
    assert.deepEqual(await acc.status(), { installed: true, loggedIn: true, plan: 'plus' });
    assert.deepEqual(await acc.status(), { installed: true, loggedIn: false });
  } finally {
    err.mock.restore();
    done();
  }
});

test('startLogin: тип chatgptDeviceCode, код и ссылка из ответа; неполный ответ — ошибка', async () => {
  const { acc, done } = await setup([
    { expect: { method: 'account/login/start', params: { type: 'chatgptDeviceCode' } }, reply: { result: { type: 'chatgptDeviceCode', loginId: 'L1', verificationUrl: 'https://x/device', userCode: 'ABCD-1234' } } },
    { expect: { method: 'account/login/start' }, reply: { result: { type: 'chatgpt', loginId: 'L2', authUrl: 'u' } } },
  ]);
  try {
    assert.deepEqual(await acc.startLogin(), { loginId: 'L1', verificationUrl: 'https://x/device', userCode: 'ABCD-1234' });
    assert.deepEqual((await Promise.resolve(acc['login'])), { loginId: 'L1', state: 'pending' }); // код в состоянии не хранится
    await assert.rejects(acc.startLogin(), /не вернул код/);
  } finally {
    done();
  }
});

test('startLogin: ссылка не на https (javascript:, http:) не отдаётся, код остаётся', async () => {
  const start = (url: string) => ({ expect: { method: 'account/login/start' }, reply: { result: { type: 'chatgptDeviceCode', loginId: 'L1', verificationUrl: url, userCode: 'ABCD-1234' } } });
  const { acc, done } = await setup([start('javascript:alert(1)'), start('http://x/device'), start('HTTPS://x/device')]);
  try {
    assert.deepEqual(await acc.startLogin(), { loginId: 'L1', verificationUrl: '', userCode: 'ABCD-1234' });
    assert.equal((await acc.startLogin()).verificationUrl, '');
    assert.equal((await acc.startLogin()).verificationUrl, 'HTTPS://x/device');
  } finally {
    done();
  }
});

test('вход завершён: уведомление переводит состояние в success и обновляет лимиты', async () => {
  const { acc, events, done } = await setup([
    { expect: { method: 'account/login/start' }, reply: { result: { type: 'chatgptDeviceCode', loginId: 'L1', verificationUrl: 'u', userCode: 'c' } }, emit: [{ method: 'account/login/completed', params: { loginId: 'L1', success: true, error: null } }] },
    { expect: { method: 'account/rateLimits/read' }, reply: { result: { rateLimits: snap({ primary: win(5), planType: 'pro' }) } } },
    { expect: { method: 'account/read' }, reply: { result: { account: { type: 'chatgpt', email: null, planType: 'pro' }, requiresOpenaiAuth: true } } },
  ]);
  try {
    await acc.startLogin();
    await waitFor(() => events.length === 1, 'лимиты после входа');
    assert.deepEqual(events[0], { kind: 'limits', limits: { primary: { usedPercent: 5 }, plan: 'pro' } });
    assert.deepEqual(await acc.status(), { installed: true, loggedIn: true, plan: 'pro', login: { loginId: 'L1', state: 'success' } });
  } finally {
    done();
  }
});

test('вход не удался: error в состоянии; чужой loginId и повторное уведомление игнорируются', async () => {
  const { acc, done } = await setup([
    {
      expect: { method: 'account/login/start' },
      reply: { result: { type: 'chatgptDeviceCode', loginId: 'L1', verificationUrl: 'u', userCode: 'c' } },
      emit: [
        { method: 'account/login/completed', params: { loginId: 'OTHER', success: true, error: null } },
        { method: 'account/login/completed', params: { loginId: 'L1', success: false, error: 'Login was not completed' } },
        { method: 'account/login/completed', params: { loginId: 'L1', success: true, error: null } },
      ],
    },
    { expect: { method: 'account/read' }, reply: { result: { account: null, requiresOpenaiAuth: true } } },
  ]);
  try {
    await acc.startLogin();
    await waitFor(() => acc['login']?.state === 'failed', 'ошибка входа');
    await new Promise((r) => setTimeout(r, 50)); // третье уведомление уже должно было прийти
    assert.deepEqual((await acc.status()).login, { loginId: 'L1', state: 'failed', error: 'Login was not completed' });
  } finally {
    done();
  }
});

test('cancelLogin отправляет loginId и помечает вход отменённым; поздний completed его не меняет', async () => {
  const { acc, sent, done } = await setup([
    { expect: { method: 'account/login/start' }, reply: { result: { type: 'chatgptDeviceCode', loginId: 'L1', verificationUrl: 'u', userCode: 'c' } } },
    { expect: { method: 'account/login/cancel', params: { loginId: 'L1' } }, reply: { result: { status: 'canceled' } }, emit: [{ method: 'account/login/completed', params: { loginId: 'L1', success: false, error: 'Login was not completed' } }] },
  ]);
  try {
    await acc.startLogin();
    await acc.cancelLogin('L1');
    await waitFor(() => sent().length >= 4, 'cancel ушёл'); // initialize, initialized, start, cancel
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(acc['login'], { loginId: 'L1', state: 'canceled' });
  } finally {
    done();
  }
});

test('logout: запрос, сброс состояния и событие limits=null', async () => {
  const { acc, events, done } = await setup([{ expect: { method: 'account/logout' }, reply: { result: {} } }]);
  try {
    await acc.logout();
    assert.deepEqual(events, [{ kind: 'limits', limits: null }]);
  } finally {
    done();
  }
});

test('rateLimits: бакет codex из rateLimitsByLimitId, секунды в мс, окна и тариф', async () => {
  const { acc, done } = await setup([
    {
      expect: { method: 'account/rateLimits/read' },
      reply: {
        result: {
          rateLimits: snap({ primary: win(99) }),
          rateLimitsByLimitId: {
            codex_other: snap({ limitId: 'codex_other', primary: win(77) }),
            codex: snap({ limitId: 'codex', primary: win(12.5, 1_800_000_000, 300), secondary: win(40, 1_800_500_000_000, 10080), planType: 'plus' }),
          },
        },
      },
    },
  ]);
  try {
    assert.deepEqual(await acc.rateLimits(), {
      primary: { usedPercent: 12.5, resetsAt: 1_800_000_000_000, windowMinutes: 300 },
      secondary: { usedPercent: 40, resetsAt: 1_800_500_000_000, windowMinutes: 10080 },
      plan: 'plus',
    });
  } finally {
    done();
  }
});

test('rateLimits: доступные сбросы, название и время окончания берутся из ответа Codex', async () => {
  const { acc, done } = await setup([{ expect: { method: 'account/rateLimits/read' }, reply: { result: {
    rateLimits: snap({ primary: win(25) }),
    rateLimitResetCredits: { availableCount: 2, credits: [
      { id: 'reset-1', resetType: 'codexRateLimits', status: 'available', grantedAt: 1_800_000_000, expiresAt: 1_801_000_000, title: 'Подарочный сброс', description: null },
      { id: 'reset-2', resetType: 'codexRateLimits', status: 'available', grantedAt: 1_800_000_000, expiresAt: null, title: null, description: null },
    ] },
  } } }]);
  try {
    assert.deepEqual(await acc.rateLimits(), {
      primary: { usedPercent: 25 },
      resetCredits: { availableCount: 2, credits: [
        { id: 'reset-1', title: 'Подарочный сброс', expiresAt: 1_801_000_000_000 },
        { id: 'reset-2', title: 'Сброс лимитов Codex' },
      ] },
    });
  } finally {
    done();
  }
});

test('сброс применяется только отдельным вызовом и после него лимиты перечитываются', async () => {
  const { acc, events, sent, done } = await setup([
    { expect: { method: 'account/rateLimits/read' }, reply: { result: { rateLimits: snap({ primary: win(75) }), rateLimitResetCredits: { availableCount: 1, credits: null } } } },
    { expect: { method: 'account/rateLimitResetCredit/consume', params: { creditId: 'reset-1', idempotencyKey: 'test-attempt-1' } }, reply: { result: { outcome: 'reset' } } },
    { expect: { method: 'account/rateLimits/read' }, reply: { result: { rateLimits: snap({ primary: win(0) }), rateLimitResetCredits: { availableCount: 0, credits: [] } } } },
  ]);
  try {
    assert.deepEqual((await acc.rateLimits())?.resetCredits, { availableCount: 1, credits: null });
    assert.equal(sent().some((m) => m.method === 'account/rateLimitResetCredit/consume'), false);
    assert.deepEqual(await acc.consumeResetCredit('reset-1', 'test-attempt-1'), {
      outcome: 'reset',
      limits: { primary: { usedPercent: 0 }, resetCredits: { availableCount: 0, credits: [] } },
    });
    assert.deepEqual(events.at(-1), { kind: 'limits', limits: { primary: { usedPercent: 0 }, resetCredits: { availableCount: 0, credits: [] } } });
  } finally {
    done();
  }
});

test('rateLimits: без бакета берётся rateLimits; снимок без окон — null; без входа — null без шума в логе', async () => {
  const { acc, done } = await setup([
    { expect: { method: 'account/rateLimits/read' }, reply: { result: { rateLimits: snap({ secondary: win(3) }), rateLimitsByLimitId: null } } },
    { expect: { method: 'account/rateLimits/read' }, reply: { result: { rateLimits: snap({}) } } },
    { expect: { method: 'account/rateLimits/read' }, reply: { error: { code: -32600, message: 'codex account authentication required to read rate limits' } } },
    { expect: { method: 'account/rateLimits/read' }, reply: { error: { code: -1, message: 'сбой' } } },
  ]);
  const err = mock.method(console, 'error', () => {});
  try {
    assert.deepEqual(await acc.rateLimits(), { secondary: { usedPercent: 3 } });
    assert.equal(await acc.rateLimits(), null);
    assert.equal(await acc.rateLimits(), null);
    assert.equal(err.mock.callCount(), 0);
    assert.equal(await acc.rateLimits(), null);
    assert.equal(err.mock.callCount(), 1); // настоящий сбой в лог попадает
  } finally {
    err.mock.restore();
    done();
  }
});

test('account/rateLimits/updated: разреженное обновление накладывается на последнее; чужой бакет игнорируется', async () => {
  const { acc, events, done } = await setup([
    { expect: { method: 'account/rateLimits/read' }, reply: { result: { rateLimits: snap({ primary: win(10, 1_800_000_000), secondary: win(20), planType: 'plus' }) } } },
    { expect: { method: 'go' }, reply: { result: {} }, emit: [
      { method: 'account/rateLimits/updated', params: { rateLimits: snap({ limitId: 'codex_other', primary: win(99) }) } },
      { method: 'account/rateLimits/updated', params: { rateLimits: snap({ limitId: 'codex', primary: win(11) }) } },
    ] },
  ]);
  try {
    await acc.rateLimits();
    await acc['server']()!.request('go');
    await waitFor(() => events.length >= 1, 'обновление');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(events.length, 1);
    assert.deepEqual(events[0], { kind: 'limits', limits: { primary: { usedPercent: 11 }, secondary: { usedPercent: 20 }, plan: 'plus' } });
  } finally {
    done();
  }
});

test('account/updated: лимиты перечитываются (выход — null)', async () => {
  const { acc, events, done } = await setup([
    { expect: { method: 'go' }, reply: { result: {} }, emit: [{ method: 'account/updated', params: { authMode: null, planType: null } }] },
    { expect: { method: 'account/rateLimits/read' }, reply: { error: { code: -32600, message: 'authentication required' } } },
  ]);
  try {
    await acc['server']()!.request('go');
    await waitFor(() => events.length === 1, 'событие');
    assert.deepEqual(events[0], { kind: 'limits', limits: null });
  } finally {
    done();
  }
});

test('models: постранично, скрытые пропущены, маппинг усилий и быстрого уровня, fastTier()', async () => {
  const { acc, sent, done } = await setup([
    {
      expect: { method: 'model/list' },
      reply: {
        result: {
          data: [
            model({ id: 'a', model: 'a', displayName: 'A', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: '' }, { reasoningEffort: 'ultra', description: '' }], additionalSpeedTiers: ['fast'], serviceTiers: [{ id: 'priority', name: 'Fast', description: '' }] }),
            model({ id: 'h', model: 'h', hidden: true }),
          ],
          nextCursor: 'c2',
        },
      },
    },
    { expect: { method: 'model/list', params: { cursor: 'c2' } }, reply: { result: { data: [model({ id: 'b', model: 'b', displayName: '', description: undefined })], nextCursor: null } } },
  ], () => ({ a: 475_000 }));
  try {
    const list = await acc.models();
    assert.deepEqual(list, [
      { value: 'a', displayName: 'A', description: 'd', supportsEffort: true, supportedEffortLevels: ['low', 'ultra'], supportsFastMode: true, fastTier: 'priority', defaultContextWindow: 475_000 },
      { value: 'b', displayName: 'b', description: '', supportsEffort: false, supportedEffortLevels: [], supportsFastMode: false },
    ]);
    assert.equal(acc.fastTier('a'), 'priority');
    assert.equal(acc.fastTier('b'), null);
    assert.equal(acc.fastTier(undefined), null);
    assert.equal(sent().filter((m) => m.method === 'model/list').length, 2);
  } finally {
    done();
  }
});

test('models: зациклившийся курсор упирается в потолок страниц', async () => {
  const steps = Array.from({ length: 25 }, () => ({ expect: { method: 'model/list' }, reply: { result: { data: [], nextCursor: 'same' } } }));
  const { acc, sent, done } = await setup(steps);
  try {
    assert.deepEqual(await acc.models(), []);
    assert.equal(sent().filter((m) => m.method === 'model/list').length, 20);
  } finally {
    done();
  }
});

test('fastTierOf: priority, имя из additionalSpeedTiers, иначе null', () => {
  const t = (id: string, name: string) => ({ id, name, description: '' });
  assert.equal(fastTierOf({ serviceTiers: [t('flex', 'Flex'), t('priority', 'Whatever')], additionalSpeedTiers: [] }), 'priority');
  assert.equal(fastTierOf({ serviceTiers: [t('x1', 'Turbo')], additionalSpeedTiers: ['TURBO'] }), 'x1');
  assert.equal(fastTierOf({ serviceTiers: [t('flex', 'Flex')], additionalSpeedTiers: ['fast'] }), null);
  assert.equal(fastTierOf({ serviceTiers: [], additionalSpeedTiers: ['fast'] }), null);
  assert.equal(modelInfoOf(model({}) as any).supportsFastMode, false);
});

test('после stop() подписка снята: уведомления не доходят', async () => {
  const { acc, events, done } = await setup([
    { expect: { method: 'go' }, reply: { result: {} }, emit: [{ method: 'account/rateLimits/updated', params: { rateLimits: snap({ primary: win(1) }) } }] },
  ]);
  try {
    const srv = acc['server']()!;
    acc.stop();
    await srv.request('go');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(events.length, 0);
  } finally {
    done();
  }
});

test('overview: зависший app-server не держит bootstrap; результат дочитывается и кэшируется', async () => {
  const { acc, sent, done } = await setup([
    { expect: { method: 'account/read' }, replyDelayMs: 400, reply: { result: { account: { type: 'chatgpt', email: null, planType: 'plus' }, requiresOpenaiAuth: true } } },
    { expect: { method: 'account/rateLimits/read' }, reply: { result: { rateLimits: snap({ primary: win(7) }) } } },
    { expect: { method: 'model/list' }, reply: { result: { data: [model({})], nextCursor: null } } },
  ]);
  try {
    const t = Date.now();
    assert.deepEqual(await acc.overview(async () => {}, 50), { loggedIn: null, limits: null, models: [] });
    assert.ok(Date.now() - t < 300, `ждали ${Date.now() - t} мс`);
    await waitFor(() => acc['modelsAt'] > 0, 'фоновое чтение');
    const o = await acc.overview(async () => {}, 50);
    assert.deepEqual(o, { loggedIn: true, limits: { primary: { usedPercent: 7 } }, models: [modelInfoOf(model({}) as any)] });
    assert.equal(sent().filter((m) => m.method === 'account/read').length, 1); // из кэша, без запросов
  } finally {
    done();
  }
});

test('overview: без входа лимиты и модели пустые; account/updated сбрасывает кэш', async () => {
  const { acc, sent, done } = await setup([
    { expect: { method: 'account/read' }, reply: { result: { account: null, requiresOpenaiAuth: true } } },
    { expect: { method: 'go' }, reply: { result: {} }, emit: [{ method: 'account/updated', params: { authMode: null, planType: null } }] },
    { expect: { method: 'account/rateLimits/read' }, reply: { error: { code: -32600, message: 'authentication required' } } },
    { expect: { method: 'account/read' }, reply: { result: { account: null, requiresOpenaiAuth: true } } },
  ]);
  try {
    assert.deepEqual(await acc.overview(async () => {}), { loggedIn: false, limits: null, models: [] });
    assert.deepEqual(await acc.overview(async () => {}), { loggedIn: false, limits: null, models: [] });
    assert.equal(sent().filter((m) => m.method === 'account/read').length, 1);
    await acc['server']()!.request('go');
    await waitFor(() => acc['statusAt'] === 0, 'сброс кэша');
    await acc.overview(async () => {});
    assert.equal(sent().filter((m) => m.method === 'account/read').length, 2);
  } finally {
    done();
  }
});

test('overview: ошибка ensure не бросается, кэша нет — loggedIn null', async () => {
  const { acc, done } = await setup([]);
  const err = mock.method(console, 'error', () => {});
  try {
    assert.deepEqual(await acc.overview(async () => { throw new Error('нет'); }), { loggedIn: null, limits: null, models: [] });
  } finally {
    err.mock.restore();
    done();
  }
});

test('ошибка чтения лимитов не затирает прежние: ни события, ни сброса', async () => {
  const { acc, events, done } = await setup([
    { expect: { method: 'account/rateLimits/read' }, reply: { result: { rateLimits: snap({ primary: win(10) }) } } },
    { expect: { method: 'go' }, reply: { result: {} }, emit: [{ method: 'account/updated', params: { authMode: 'chatgpt', planType: 'plus' } }] },
    { expect: { method: 'account/rateLimits/read' }, reply: { error: { code: -1, message: 'сеть' } } },
  ]);
  const err = mock.method(console, 'error', () => {});
  try {
    await acc.rateLimits();
    await acc['server']()!.request('go');
    await waitFor(() => err.mock.callCount() === 1, 'ошибка чтения');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(events.length, 0);
    assert.deepEqual(acc['limits'], { primary: { usedPercent: 10 } });
  } finally {
    err.mock.restore();
    done();
  }
});

test('cancelLogin: при ошибке app-server вход остаётся pending', async () => {
  const { acc, done } = await setup([
    { expect: { method: 'account/login/start' }, reply: { result: { type: 'chatgptDeviceCode', loginId: 'L1', verificationUrl: 'u', userCode: 'c' } } },
    { expect: { method: 'account/login/cancel' }, reply: { error: { code: -1, message: 'нет' } } },
  ]);
  try {
    await acc.startLogin();
    await assert.rejects(acc.cancelLogin('L1'));
    assert.deepEqual(acc['login'], { loginId: 'L1', state: 'pending' });
  } finally {
    done();
  }
});

test('sync при смене app-server: подписка переезжает, незавершённый вход сбрасывается', async () => {
  const a = await setup([
    { expect: { method: 'account/login/start' }, reply: { result: { type: 'chatgptDeviceCode', loginId: 'L1', verificationUrl: 'u', userCode: 'c' } } },
    { expect: { method: 'go' }, reply: { result: {} }, emit: [{ method: 'account/rateLimits/updated', params: { rateLimits: snap({ primary: win(1) }) } }] },
  ]);
  const b = await setup([
    { expect: { method: 'go' }, reply: { result: {} }, emit: [{ method: 'account/rateLimits/updated', params: { rateLimits: snap({ primary: win(2) }) } }] },
  ]);
  try {
    let cur = a.srv;
    const acc = new CodexAccount(() => cur);
    const events: CodexAccountEvent[] = [];
    acc.onEvent((e) => events.push(e));
    acc.sync();
    await acc.startLogin();
    assert.equal(acc['login']?.state, 'pending');
    cur = b.srv;
    acc.sync();
    assert.equal(acc['login'], null);
    await a.srv.request('go'); // старый сервер: уведомление не доходит
    await b.srv.request('go');
    await waitFor(() => events.length === 1, 'уведомление нового сервера');
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(events, [{ kind: 'limits', limits: { primary: { usedPercent: 2 } } }]);
    acc.stop();
  } finally {
    a.done();
    b.done();
  }
});

// ---- гонки кэша: ручной app-server (ответы отдаёт тест) ----

type Call = { method: string; params: any; resolve: (v: any) => void; reject: (e: Error) => void; taken: boolean };

function stub() {
  const calls: Call[] = [];
  const auto: Record<string, unknown> = {};
  let handler: ((m: string, p: any) => void) | null = null;
  const srv = {
    request: (method: string, params: any) =>
      new Promise((resolve, reject) => {
        if (method in auto) {
          const v = auto[method];
          if (v instanceof Error) reject(v);
          else resolve(v);
        }
        calls.push({ method, params, resolve, reject, taken: method in auto });
      }),
    onNotification: (h: (m: string, p: any) => void) => {
      handler = h;
      return () => (handler = null);
    },
  } as unknown as AppServer;
  const acc = new CodexAccount(() => srv);
  const events: CodexAccountEvent[] = [];
  acc.onEvent((e) => events.push(e));
  acc.sync();
  const count = (m: string) => calls.filter((c) => c.method === m).length;
  /** Ждёт следующий ещё не взятый запрос метода `m` */
  const take = async (m: string): Promise<Call> => {
    let c: Call | undefined;
    await waitFor(() => !!(c = calls.find((x) => x.method === m && !x.taken)), `запрос ${m}`, 2000);
    c!.taken = true;
    return c!;
  };
  return { acc, calls, auto, events, count, take, notify: (m: string, p?: any) => handler?.(m, p) };
}

const LOGGED = { account: { type: 'chatgpt', email: null, planType: 'plus' }, requiresOpenaiAuth: true };
const OUT = { account: null, requiresOpenaiAuth: true };
const LIMITS = { rateLimits: snap({ primary: win(3) }) };
const MODELS = { data: [model({})], nextCursor: null };
const ensureNoop = async () => {};

/** Кэш заполнен: вошёл, лимиты и модели свежие */
async function prime() {
  const t = stub();
  t.auto['account/read'] = LOGGED;
  t.auto['account/rateLimits/read'] = LIMITS;
  t.auto['model/list'] = MODELS;
  const o = await t.acc.overview(ensureNoop);
  assert.equal(o.loggedIn, true);
  delete t.auto['account/read'];
  return t;
}

test('кэш: ответ account/read, ушедший до смены аккаунта, не пишется; чтение повторяется (залипший true)', async () => {
  const t = stub();
  t.auto['account/rateLimits/read'] = new Error('authentication required');
  const ov = t.acc.overview(ensureNoop);
  const r1 = await t.take('account/read');
  t.notify('account/updated', { authMode: null, planType: null }); // выход: эпоха сменилась
  r1.resolve(LOGGED); // запоздавший ответ прошлой эпохи
  const r2 = await t.take('account/read'); // refresh повторил чтение
  r2.resolve(OUT);
  assert.deepEqual(await ov, { loggedIn: false, limits: null, models: [] });
});

test('кэш: запоздавший loggedIn=false после входа не залипает; bootstrap дожидается нового чтения', async () => {
  const t = stub();
  t.auto['account/rateLimits/read'] = LIMITS;
  t.auto['model/list'] = MODELS;
  const ov = t.acc.overview(ensureNoop);
  const r1 = await t.take('account/read');
  t.notify('account/updated', { authMode: 'chatgpt', planType: 'plus' }); // вход
  r1.resolve(OUT);
  (await t.take('account/read')).resolve(LOGGED);
  const o = await ov;
  assert.equal(o.loggedIn, true);
  assert.deepEqual(o.limits, { primary: { usedPercent: 3 } });
  assert.equal(o.models.length, 1);
});

test('кэш: пока идёт перечитывание после сброса, loggedIn = null, а не false и не старое true', async () => {
  const t = await prime();
  t.notify('account/updated', { authMode: null, planType: null });
  const o = await t.acc.overview(ensureNoop, 30);
  assert.deepEqual(o, { loggedIn: null, limits: null, models: [] });
  (await t.take('account/read')).resolve(LOGGED);
});

test('кэш: два параллельных overview делят одно чтение', async () => {
  const t = stub();
  t.auto['account/rateLimits/read'] = LIMITS;
  t.auto['model/list'] = MODELS;
  const a = t.acc.overview(ensureNoop);
  const b = t.acc.overview(ensureNoop);
  (await t.take('account/read')).resolve(LOGGED);
  const [x, y] = await Promise.all([a, b]);
  assert.equal(x.loggedIn, true);
  assert.deepEqual(x, y);
  assert.equal(t.count('account/read'), 1);
  assert.equal(t.count('model/list'), 1);
});

test('кэш: после таймаута bootstrap по завершении чтения приходит событие codex (один раз); без таймаута — нет', async () => {
  const t = stub();
  t.auto['account/rateLimits/read'] = LIMITS;
  t.auto['model/list'] = MODELS;
  const first = await t.acc.overview(ensureNoop, 20);
  assert.equal(first.loggedIn, null);
  (await t.take('account/read')).resolve(LOGGED);
  await waitFor(() => t.events.some((e) => e.kind === 'codex'), 'событие codex');
  const ev = t.events.filter((e) => e.kind === 'codex');
  assert.equal(ev.length, 1);
  assert.deepEqual(ev[0], { kind: 'codex', loggedIn: true, limits: { primary: { usedPercent: 3 } }, models: [modelInfoOf(model({}) as any)] });

  const u = stub();
  u.auto['account/read'] = OUT;
  await u.acc.overview(ensureNoop);
  assert.equal(u.events.filter((e) => e.kind === 'codex').length, 0);
});

test('кэш: событие codex не шлётся, если чтение не удалось (loggedIn неизвестен)', async () => {
  const t = stub();
  const err = mock.method(console, 'error', () => {});
  try {
    await t.acc.overview(ensureNoop, 20);
    (await t.take('account/read')).reject(new Error('сбой'));
    await waitFor(() => t.acc['refreshing'] === null, 'конец чтения');
    assert.equal(t.events.length, 0);
  } finally {
    err.mock.restore();
  }
});

test('кэш: «нужен вход» у лимитов тоже запоминается — повторного запроса и бродкаста null нет', async () => {
  const t = stub();
  t.auto['account/read'] = { account: { type: 'apiKey' }, requiresOpenaiAuth: false };
  t.auto['account/rateLimits/read'] = new Error('authentication required');
  t.auto['model/list'] = MODELS;
  await t.acc.overview(ensureNoop);
  assert.equal(t.count('account/rateLimits/read'), 1);
  assert.equal(t.events.filter((e) => e.kind === 'limits').length, 1);
  t.acc['statusAt'] = 0; // статус устарел, лимиты — нет
  await t.acc.overview(ensureNoop);
  assert.equal(t.count('account/rateLimits/read'), 1);
  assert.equal(t.events.filter((e) => e.kind === 'limits').length, 1);
});

test('кэш: модели живут 5 мин, лимиты 30 с — устаревшее читается отдельно от остального', async () => {
  const t = await prime();
  assert.deepEqual([t.count('account/read'), t.count('account/rateLimits/read'), t.count('model/list')], [1, 1, 1]);
  await t.acc.overview(ensureNoop);
  assert.deepEqual([t.count('account/read'), t.count('account/rateLimits/read'), t.count('model/list')], [1, 1, 1]); // всё свежее
  t.acc['modelsAt'] -= 6 * 60_000;
  await t.acc.overview(ensureNoop);
  assert.deepEqual([t.count('account/read'), t.count('account/rateLimits/read'), t.count('model/list')], [1, 1, 2]);
  t.acc['limitsAt'] -= 31_000;
  await t.acc.overview(ensureNoop);
  assert.deepEqual([t.count('account/read'), t.count('account/rateLimits/read'), t.count('model/list')], [1, 2, 2]);
});

test('кэш: ошибка account/read оставляет прежние данные', async () => {
  const t = await prime();
  const err = mock.method(console, 'error', () => {});
  try {
    t.acc['statusAt'] = 0;
    t.auto['account/read'] = new Error('сбой');
    const o = await t.acc.overview(ensureNoop);
    assert.equal(o.loggedIn, true);
    assert.equal(o.models.length, 1);
    assert.deepEqual(o.limits, { primary: { usedPercent: 3 } });
  } finally {
    err.mock.restore();
  }
});

test('кэш: ошибка чтения лимитов в refresh не шлёт событие и не сбрасывает лимиты', async () => {
  const t = await prime();
  const err = mock.method(console, 'error', () => {});
  try {
    t.events.length = 0;
    t.acc['limitsAt'] = 0;
    t.auto['account/rateLimits/read'] = new Error('сеть');
    const o = await t.acc.overview(ensureNoop);
    assert.deepEqual(o.limits, { primary: { usedPercent: 3 } });
    assert.equal(t.events.length, 0);
  } finally {
    err.mock.restore();
  }
});

test('logout и успешный вход сбрасывают кэш', async () => {
  const t = await prime();
  t.auto['account/logout'] = {};
  await t.acc.logout();
  assert.equal(t.acc['statusAt'], 0);
  assert.equal(t.acc['loggedIn'], false);
  t.auto['account/read'] = OUT;
  assert.deepEqual(await t.acc.overview(ensureNoop), { loggedIn: false, limits: null, models: [] });
  assert.equal(t.count('account/read'), 2); // перечитано после выхода

  const u = await prime();
  u.auto['account/login/start'] = { type: 'chatgptDeviceCode', loginId: 'L', verificationUrl: 'u', userCode: 'c' };
  await u.acc.startLogin();
  u.notify('account/login/completed', { loginId: 'L', success: true, error: null });
  assert.equal(u.acc['statusAt'], 0);
  assert.equal(u.acc['loggedIn'], null);
});

test('browser login uses chatgpt OAuth and preserves an early completion notification', async () => {
  const { srv, acc, done, sent } = await setup([
    { expect: { method: 'account/login/start', params: { type: 'chatgpt' } }, reply: { result: { type: 'chatgpt', loginId: 'B1', authUrl: 'https://auth.openai.com/oauth/authorize?state=test' } } },
    { expect: { method: 'account/rateLimits/read' }, reply: { result: { rateLimits: snap({}) } } },
  ]);
  const originalRequest = srv.request.bind(srv);
  mock.method(srv, 'request', async (method: string, params: any) => {
    if (method === 'account/login/start') acc['onNotification']('account/login/completed', { loginId: 'B1', success: true });
    return originalRequest(method, params);
  });
  try {
    assert.deepEqual(await acc.startBrowserLogin(), { loginId: 'B1', authUrl: 'https://auth.openai.com/oauth/authorize?state=test' });
    assert.equal(sent().find((x) => x.method === 'account/login/start').params.type, 'chatgpt');
    assert.equal(acc.loginStatus('other'), null);
    assert.equal(acc.loginStatus('B1')!.state, 'success');
  } finally { done(); }
});

test('browser login rejects URLs outside the OpenAI authorization hosts', async () => {
  const { acc, done } = await setup([
    { expect: { method: 'account/login/start' }, reply: { result: { type: 'chatgpt', loginId: 'B1', authUrl: 'https://evil.test/collect' } } },
    { expect: { method: 'account/login/cancel', params: { loginId: 'B1' } }, reply: { result: { status: 'canceled' } } },
  ]);
  try { await assert.rejects(acc.startBrowserLogin(), /страниц/); } finally { done(); }
});

test('replacing app-server invalidates the cached models and publishes its new catalog to open tabs', async (t) => {
  const previous = await prime();
  const next = stub();
  t.after(() => { previous.acc.stop(); next.acc.stop(); });
  next.auto['account/read'] = LOGGED;
  next.auto['account/rateLimits/read'] = LIMITS;
  next.auto['model/list'] = { data: [model({ model: 'gpt-6.3-astra' })], nextCursor: null };
  previous.acc['server'] = () => next.acc['server']();
  previous.acc.sync();
  await previous.acc.publishOverview(ensureNoop);
  const event = previous.events.findLast((e) => e.kind === 'codex');
  assert.equal(event?.kind, 'codex');
  assert.equal(event?.kind === 'codex' && event.models[0]?.value, 'gpt-6.3-astra');
  assert.equal(event?.kind === 'codex' && event.models[0]?.displayName, 'GPT-6.3 Astra');
  assert.equal(next.count('model/list'), 1);
});

test('formatCodexModelName normalizes GPT-6/5 model versions and preserves non-GPT names', () => {
  assert.equal(formatCodexModelName('gpt-6-astra', 'Astra'), 'GPT-6.0 Astra');
  assert.equal(formatCodexModelName('gpt-6-astra', 'GPT-6-Astra'), 'GPT-6.0 Astra');
  assert.equal(formatCodexModelName('gpt-6.1-sol', 'GPT-6.1-Sol'), 'GPT-6.1 Sol');
  assert.equal(formatCodexModelName('gpt-6.2-sol', 'GPT-6.2-Sol'), 'GPT-6.2 Sol');
  assert.equal(formatCodexModelName('gpt-6.2-astra', 'GPT-6.2-Astra'), 'GPT-6.2 Astra');
  assert.equal(formatCodexModelName('gpt-6.3-astra', 'GPT-6.3-Astra'), 'GPT-6.3 Astra');
  assert.equal(formatCodexModelName('gpt-6.3-astra-2026-12-01', 'Astra'), 'GPT-6.3 Astra');
  assert.equal(formatCodexModelName('gpt-6.1-terra', 'GPT-6.1 Terra'), 'GPT-6.1 Terra');
  assert.equal(formatCodexModelName('gpt-6-luna', 'GPT-6-Luna'), 'GPT-6.0 Luna');
  assert.equal(formatCodexModelName('gpt-5.6-sol', 'GPT-5.6-Sol'), 'GPT-5.6 Sol');
  assert.equal(formatCodexModelName('gpt-5.5', 'GPT-5.5'), 'GPT-5.5');
  assert.equal(formatCodexModelName('gpt-5.3-codex', 'GPT-5.3-Codex'), 'GPT-5.3 Codex');
  assert.equal(formatCodexModelName('gpt-5.1-codex-mini'), 'GPT-5.1 Codex Mini');
  assert.equal(formatCodexModelName('astra-6.4', 'Astra'), 'Astra 6.4');
  assert.equal(formatCodexModelName('custom-model', 'Custom Model'), 'Custom Model');
});
