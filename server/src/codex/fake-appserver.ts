// Фейковый `codex app-server` для тестов: node fake-appserver.ts <scenario.json>
// Протокол как у настоящего: JSON по строке, без "jsonrpc".
//
// Сценарий — JSON-массив шагов, выполняются по порядку. Шаг — объект с любыми из полей (порядок обработки внутри шага
// такой же, как ниже):
//   expect: {method, params?}   ждать запрос (или уведомление) клиента с этим методом; params — подмножество:
//                               каждый указанный ключ должен совпасть (объекты — рекурсивно, массивы — поэлементно по длине
//                               ожидаемого, остальное — строго). Иной метод или несовпадение params — ошибка в stderr, exit 3.
//   reply: {result: any} | {error: {code, message}}   ответить на запрос из expect (id берётся из запроса)
//   replyDelayMs: N   пауза перед reply (мс)
//   emit: [{method, params?, delayMs?}]   послать уведомления; delayMs — пауза перед каждым (мс)
//   stderr: "текст"   написать строку в stderr
//   serverRequest: {method, params?, id?}   послать клиенту запрос сервера (id по умолчанию "srv-N") и ждать его ответа
//   expectResponse: {result?: any, error?: any}   (вместе с serverRequest) подмножество ответа клиента, иначе exit 3
//   exit: <код>   завершить процесс с этим кодом
//   async: true   (вместе с expect) шаг может сработать «вне очереди»: пока фейк ждёт что-то другое (ответ на
//                 serverRequest или следующий expect), пришедший запрос с методом такого шага обрабатывается им, а не
//                 считается ошибкой. Если очередь до шага дошла, а он уже выполнен, он пропускается.
// Шаг без expect (только emit / serverRequest / stderr / exit) просто выполняется сразу после предыдущего шага.
// Сервер сам отвечает на `initialize` ({userAgent, codexHome}) и принимает уведомление `initialized` — их в сценарий
// писать не нужно и они не расходуют шаги; любой другой запрос до `initialized` — ошибка (exit 3). Остальные сообщения
// клиента, не подходящие ни текущему ожиданию, ни async-шагу, — ошибка (exit 3). После конца сценария процесс живёт до
// закрытия stdin; лишние запросы клиента получают ошибку -32601, лишние уведомления игнорируются.
//
// Режим «по методу» — сценарий объектом вместо массива, порядок запросов не важен (для сквозных проверок, где
// thread/read, thread/list, account/* приходят когда угодно и сколько угодно раз):
//   { "mode": "byMethod", "handlers": { "<method>": { "result": any | "error": {code, message},
//                                                      "delayMs": N, "emit": [{method, params?, delayMs?}],
//                                                      "serverRequest": {method, params?, id?} } } }
// Обработчик может быть массивом: n-й запрос с этим методом получает n-й элемент, после последнего повторяется он.
// На каждый запрос с этим методом фейк отвечает result/error (после delayMs), затем шлёт emit и serverRequest (ответ клиента
// на него игнорируется). Запрос без обработчика получает ошибку -32601, уведомления клиента игнорируются, `initialize`
// и `initialized` обрабатываются как в последовательном режиме. Последовательный режим (массив) работает как раньше.
// Переменная окружения FAKE_APPSERVER_LOG=<файл>: каждое сообщение клиента дописывается туда строкой JSON
// (в т.ч. initialize и initialized) — для проверок в тестах.
import fs from 'node:fs';
import readline from 'node:readline';

type Msg = { id?: number | string; method?: string; params?: any; result?: any; error?: any };

function matchSubset(expected: any, actual: any): boolean {
  if (expected === null || typeof expected !== 'object') return expected === actual;
  if (actual === null || typeof actual !== 'object') return false;
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length >= expected.length && expected.every((e, i) => matchSubset(e, actual[i]));
  }
  return Object.entries(expected).every(([k, v]) => matchSubset(v, (actual as any)[k]));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function main(): void {
  const scenario = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const byMethod = !Array.isArray(scenario) && scenario?.mode === 'byMethod' ? (scenario.handlers ?? {}) : null;
  const steps: any[] = byMethod ? [] : scenario;
  const logPath = process.env.FAKE_APPSERVER_LOG;
  const send = (m: object) => process.stdout.write(JSON.stringify(m) + '\n');
  const fail = (text: string): never => {
    console.error('[fake-appserver]', text);
    process.exit(3);
  };

  const queue: Msg[] = [];
  let waiter: ((m: Msg) => void) | null = null;
  const next = (): Promise<Msg> => (queue.length ? Promise.resolve(queue.shift()!) : new Promise((r) => (waiter = r)));

  let ready = false;
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    if (logPath) fs.appendFileSync(logPath, line + '\n');
    const m: Msg = JSON.parse(line);
    if (m === null || typeof m !== 'object') return;
    if (m.method === 'initialize' && m.id !== undefined) {
      send({ id: m.id, result: { userAgent: 'fake-appserver/1', codexHome: process.env.CODEX_HOME ?? '' } });
      return;
    }
    if (m.method === 'initialized') {
      ready = true;
      return;
    }
    if (!ready) fail(`сообщение ${m.method ?? 'ответ'} до initialized`);
    if (byMethod) {
      void answerByMethod(m);
      return;
    }
    if (waiter) {
      const w = waiter;
      waiter = null;
      w(m);
    } else queue.push(m);
  });
  rl.on('close', () => process.exit(0));

  let byMethodSrv = 0;
  const calls = new Map<string, number>();
  async function answerByMethod(m: Msg): Promise<void> {
    // ответы клиента на serverRequest и уведомления — без реакции
    if (m.method === undefined || m.id === undefined) return;
    const spec = Object.hasOwn(byMethod!, m.method) ? byMethod![m.method] : null;
    const n = calls.get(m.method) ?? 0;
    calls.set(m.method, n + 1);
    const h = Array.isArray(spec) ? spec[Math.min(n, spec.length - 1)] : spec;
    if (!h) {
      send({ id: m.id, error: { code: -32601, message: `Нет обработчика для ${m.method}` } });
      return;
    }
    if (h.delayMs) await sleep(h.delayMs);
    send(h.error !== undefined ? { id: m.id, error: h.error } : { id: m.id, result: h.result ?? {} });
    for (const e of h.emit ?? []) {
      if (e.delayMs) await sleep(e.delayMs);
      send(e.params === undefined ? { method: e.method } : { method: e.method, params: e.params });
    }
    const sr = h.serverRequest;
    if (sr) {
      const id = sr.id ?? `srv-${++byMethodSrv}`;
      send(sr.params === undefined ? { id, method: sr.method } : { id, method: sr.method, params: sr.params });
    }
  }

  const consumed = new Set<number>();
  let srvN = 0;

  // Ждёт сообщение, подходящее accept; чужое отдаёт async-шагу после cur, иначе — ошибка.
  async function receive(accept: (m: Msg) => boolean, want: string, cur: number): Promise<Msg> {
    for (;;) {
      const m = await next();
      if (accept(m)) return m;
      const j = steps.findIndex((s, k) => k > cur && !consumed.has(k) && s.async && s.expect && s.expect.method === m.method);
      if (j < 0) return fail(`шаг ${cur}: ждали ${want}, пришло ${JSON.stringify(m)}`);
      await runStep(j, m);
    }
  }

  async function runStep(i: number, pre?: Msg): Promise<void> {
    const step = steps[i];
    consumed.add(i);
    const at = `шаг ${i}`;
    let req: Msg | null = null;
    if (step.expect) {
      req = pre ?? (await receive((m) => m.method === step.expect.method, step.expect.method, i));
      if (step.expect.params !== undefined && !matchSubset(step.expect.params, req.params)) {
        fail(`${at}: params ${req.method} не совпали: ${JSON.stringify(req.params)}`);
      }
    }
    if (step.reply) {
      if (!req || req.id === undefined) fail(`${at}: reply без запроса с id`);
      if (step.replyDelayMs) await sleep(step.replyDelayMs);
      send({ id: req!.id, ...step.reply });
    }
    for (const e of step.emit ?? []) {
      if (e.delayMs) await sleep(e.delayMs);
      send(e.params === undefined ? { method: e.method } : { method: e.method, params: e.params });
    }
    if (step.stderr !== undefined) console.error(step.stderr);
    if (step.serverRequest) {
      const sr = step.serverRequest;
      const id = sr.id ?? `srv-${++srvN}`;
      send(sr.params === undefined ? { id, method: sr.method } : { id, method: sr.method, params: sr.params });
      const resp = await receive((m) => m.method === undefined && m.id === id, `ответ на ${id}`, i);
      if (step.expectResponse && !matchSubset(step.expectResponse, resp)) fail(`${at}: ответ клиента не совпал: ${JSON.stringify(resp)}`);
    }
    if (step.exit !== undefined) process.exit(step.exit);
  }

  if (byMethod) return;
  void (async () => {
    for (let i = 0; i < steps.length; i++) if (!consumed.has(i)) await runStep(i);
    // сценарий кончился: лишние запросы — ошибка, уведомления игнорируем
    for (;;) {
      const m = await next();
      if (m.method !== undefined && m.id !== undefined) send({ id: m.id, error: { code: -32601, message: `Нет шага для ${m.method}` } });
    }
  })();
}

main();
