# Второй движок чатов: Codex — план реализации

> **Для исполнителей:** обязательный скилл — `superpowers:subagent-driven-development` (или `superpowers:executing-plans`).
> Это большой план: перед стартом прочитать `big-plan-execution` и обсудить с пользователем, что можно отложить.
> Шаги отмечаются `- [ ]`.

**Цель:** при создании чата можно выбрать Claude или Codex; Codex-чат работает в том же интерфейсе, включая планировщик и Telegram-бота.

**Архитектура:** сервер говорит с `codex app-server` (JSONL по stdio, без поля `jsonrpc`) через тонкий клиент; `CodexRunner`
реализует тот же интерфейс `ChatRunner`, что и Claude-`Runner`, и переводит события Codex в те же события вебсокета
(`runner`, `stream`, `turn_end`). История и список чатов Codex собираются из ответов app-server и подмешиваются в
существующие «каталог» и «индекс сообщений» через общие интерфейсы. Веб почти не меняется: движок — поле чата.

**Стек:** Node 24 (TS без сборки), Fastify, `node --test`; Codex CLI 0.164.0 (закреплён); React + Vite.

**Спека:** `docs/superpowers/specs/2026-10-24-codex-engine-design.md`

## Глобальные ограничения

- Версия Codex CLI закреплена: `0.164.0`; типы протокола генерируются той же версией (`codex app-server generate-ts`).
- Claude-чаты работают как раньше: существующие тесты (`cd server && npm test`) и `npm run typecheck` проходят после каждой задачи; чаты без поля `engine` — Claude.
- Работа идёт на ветке `wip/voice-pwa-queue-codex-plan` (дерево чистое на старте). Worktree не создавать. Коммиты — только по просьбе пользователя; границы задач для ревью фиксируются снимками дерева (`.superpowers/sdd/<план>/snap.sh`, `pkg.sh`), а не коммитами. Пушить нельзя.
- Codex-процесс запускается с `CODEX_HOME=<DATA_DIR>/codex-home` (свой; `~/.codex` не трогаем). Тестовый экземпляр обязан
  задавать свой `CLAUDE_WEB_DATA_DIR`, а значит и свой `codex-home`.
- Никаких `systemctl restart`; перезапуск — только `claude-web restart`, последним шагом (см. `CLAUDE.md`).
- Пароли, токены входа Codex и `auth.json` не логировать и не копировать между экземплярами.
- Удалять тестовые чаты (`~/.claude/projects/-tmp-*`) и временные папки после проверок.
- Тесты Codex-части идут на фейковом app-server (`server/src/codex/fake-appserver.ts`), не на живом аккаунте.
- Модель в живых проверках Claude — haiku.

## Фокус ревью (чего нет в спеке, но укусит)

1. Codex не установлен или нет входа: «Новый чат → Codex» даёт понятную ошибку, а не падение; пункт движка в форме неактивен.
2. Процесс app-server упал посреди хода: все Codex-чаты уходят в `error`, висящие запросы разрешений отклонены, следующая отправка поднимает процесс заново и возобновляет чат.
3. Сервер перезапущен, открыт старый Codex-чат без живого раннера: история читается (без раннера), отправка возобновляет тред.
4. Огромный вывод команды (мегабайты `aggregatedOutput`): в истории и результатах инструмента обрезается так же, как у Claude.
5. Остановка во время висящего запроса разрешения: запрос отклонён, ход прерван, очередь на паузе.

---

## Карта файлов

| Файл | Ответственность |
|---|---|
| `deploy/install-codex.sh` (новый) | ставит закреплённый CLI в `<DATA_DIR>/codex/` без sudo |
| `server/src/codex/gen/` (новый, сгенерирован) | типы протокола |
| `server/src/codex/appserver.ts` (новый) | клиент JSONL: запросы, уведомления, запросы сервера |
| `server/src/codex/fake-appserver.ts` (новый) | фейк для тестов |
| `server/src/engine.ts` (новый) | `Engine`, `ChatRunner`, общие типы раннера |
| `server/src/codex/runner.ts` (новый) | `CodexRunner` |
| `server/src/codex/history.ts` (новый) | `CodexHistory`: элементы треда → `ClientItem`, окно, результаты инструментов |
| `server/src/codex/catalog.ts` (новый) | `CodexCatalog`: треды → `SessionSummary` |
| `server/src/codex/account.ts` (новый) | вход, лимиты, модели |
| `server/src/codex/env-sync.ts` (новый) | инструкции, скиллы, MCP из Claude в `codex-home` |
| `server/src/runner.ts`, `state.ts`, `index.ts`, `chatbot.ts`, `schedules.ts`, `schedule-cli.ts`, `config.ts` | правки |
| `web/src/...` | `types.ts`, `NewChat.tsx`, `ChatControls.tsx`, `Sidebar.tsx`, `ChatHeader.tsx`, `RateLimits.tsx`, `SettingsPage.tsx`, форма планировщика |

---

### Task 1: Установка закреплённого Codex CLI и типы протокола

**Файлы:**
- Создать: `deploy/install-codex.sh`, `deploy/tests/codex-install.test.sh`, `server/src/codex/gen/*` (сгенерировано), `server/src/codex/version.ts`
- Править: `server/src/config.ts` (`codexPath`, `CODEX_HOME_DIR`), `server/package.json` (скрипт `codex:types`), `README.md`

**Интерфейсы:**
- Производит: `CODEX_VERSION = '0.164.0'` (`version.ts`); в `config.ts`: `Config.codexPath: string` (по умолчанию `<DATA_DIR>/codex/bin/codex`), `export const CODEX_HOME_DIR = path.join(DATA_DIR, 'codex-home')`.

- [ ] **Шаг 1: Тест скрипта.** `deploy/tests/codex-install.test.sh` (по образцу `access.test.sh`: подменённый `npm`, временная `DATA_DIR`): скрипт вызывает `npm pack @openai/codex@0.164.0-linux-x64`, распаковывает, кладёт бинарь в `<DATA_DIR>/codex/bin/codex` (исполняемый); повторный запуск при той же версии ничего не качает; выход ≠ 0 при неподдерживаемой архитектуре. Ожидание до реализации: FAIL.
- [ ] **Шаг 2: `install-codex.sh`.** Без sudo; архитектура → пакет `linux-x64`/`linux-arm64`; версия читается из `server/src/codex/version.ts`; пишет `<DATA_DIR>/codex/VERSION`.
- [ ] **Шаг 3: `npm run codex:types`** вызывает `codex app-server generate-ts --out src/codex/gen` с `CODEX_HOME`, указывающим на временную папку; запустить и закоммитить результат в дерево (не в git). Проверить, что `npm run typecheck` принимает сгенерированные файлы (относительные импорты без расширений): если нет — настроить `tsconfig` (исключить `gen` из проверки или `skipLibCheck`) и записать решение здесь.
- [ ] **Шаг 4: Запустить** `bash deploy/tests/codex-install.test.sh` → PASS; реально запустить скрипт и `codex --version` → `codex-cli 0.164.0`.

### Task 2: Клиент app-server и фейковый сервер

**Файлы:**
- Создать: `server/src/codex/appserver.ts`, `server/src/codex/fake-appserver.ts`, `server/src/codex/appserver.test.ts`

**Интерфейсы:**
- Производит (`appserver.ts`):
  ```ts
  export class AppServer {
    constructor(opts: { codexPath: string; codexHome: string; args?: string[]; env?: Record<string,string> });
    start(): Promise<void>;                                   // spawn, initialize, initialized
    request<T = unknown>(method: string, params?: unknown): Promise<T>;
    onNotification(h: (method: string, params: any) => void): () => void;
    onServerRequest(h: (method: string, params: any) => Promise<unknown>): void;  // ответ уходит серверу
    onExit(h: (code: number | null) => void): void;
    readonly running: boolean;
    stop(): void;
  }
  ```
- `fake-appserver.ts`: скрипт `node fake-appserver.ts <scenario.json>`; сценарий — массив шагов `{expect: {method}, reply: {...} | emit: [{method, params}] | serverRequest: {...}}`. Тесты следующих задач расширяют сценарии, не меняя формат.

- [ ] **Шаг 1: Тесты** (`appserver.test.ts`, на фейке): `request` получает ответ по `id`; ошибка `{error}` → reject; уведомление доходит до подписчика; запрос сервера (`item/commandExecution/requestApproval`) вызывает обработчик, его результат уходит как `{id, result}`; выход процесса → `running === false` и вызван `onExit`, висящие `request` отклонены; `initialize` вызывается один раз с `clientInfo.name = 'claude-web'`, `capabilities.experimentalApi = true`, затем уходит `{"method":"initialized"}`.
- [ ] **Шаг 2: Реализация.** Построчный разбор stdout (JSONL), `stderr` в `console.error` с префиксом `[codex]`; без поля `jsonrpc`; таймаут `request` по умолчанию 60 с (переопределяется).
- [ ] **Шаг 3: Запустить** `cd server && node --test src/codex/appserver.test.ts` → PASS; живая проверка: поднять реальный CLI из задачи 1, `account/read` → `{account: null, requiresOpenaiAuth: true}`.

### Task 3: Абстракция движка

**Файлы:**
- Создать: `server/src/engine.ts`
- Править: `server/src/state.ts` (`SessionSettings.engine?: Engine`, `EffortLevel` расширить до `string`, проверка на маршруте по списку моделей движка; `AppState.engines: Record<string, Engine>` — чаты Codex по id), `server/src/runner.ts` (`Runner implements ChatRunner`, `readonly engine = 'claude'`; `RunnerManager.start` принимает `engine` и фабрику), `server/src/index.ts` (типы `Runner` → `ChatRunner`), `server/src/runner.test.ts`

**Интерфейсы:**
- Производит (`engine.ts`):
  ```ts
  export type Engine = 'claude' | 'codex';
  export type UserContent = string | Array<{ type: 'text'; text: string } | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }>;
  export interface ChatRunner {
    readonly engine: Engine; readonly sessionId: string; readonly cwd: string;
    state: RunnerState; lastActivity: number;
    readonly busy: boolean; readonly hasBackgroundWork: boolean; readonly hasQueue: boolean;
    send(content: UserContent, uuid?: string): void;
    enqueue(content: UserContent, uuid?: string): void;
    sendQueued(uuid: string): boolean; cancelQueued(uuid: string): boolean;
    interrupt(): Promise<void>;
    respond(requestId: string, d: PermissionDecision): Promise<boolean>;
    setModel(m: string): Promise<void>; setEffort(e: EffortLevel): Promise<void>;
    setPermissionMode(m: PermissionMode): Promise<void>; setFast(on: boolean): Promise<void>;
    supportedCommands(): Promise<unknown[]>; supportedModels(): Promise<unknown[]>;
    planUsage(): Promise<unknown>;
    snapshot(): RunnerState; close(): void;
  }
  export type RunnerFactory = (o: RunnerOptions) => ChatRunner;
  ```
  `RunnerManager` получает `factories: Record<Engine, RunnerFactory>` третьим аргументом конструктора (по умолчанию только `claude`); `start(opts: { …, engine?: Engine })`.

- [ ] **Шаг 1: Тест** в `runner.test.ts`: `RunnerManager.start({engine:'codex'})` вызывает фабрику `codex` (фейк), а без `engine` — `claude`; без зарегистрированной фабрики — ошибка «Движок Codex не настроен».
- [ ] **Шаг 2: Реализация.** Только типы и диспетчеризация; поведение Claude-`Runner` не менять.
- [ ] **Шаг 3: Проверка:** `cd server && npm run typecheck && npm test` — всё PASS.

### Task 4: `CodexRunner` — ход, поток, остановка, настройки

**Файлы:**
- Создать: `server/src/codex/runner.ts`, `server/src/codex/runner.test.ts`
- Править: `server/src/codex/fake-appserver.ts` (сценарии)

**Интерфейсы:**
- Потребляет: `AppServer` (задача 2), `ChatRunner`/`RunnerState` (задача 3).
- Производит: `export class CodexRunner implements ChatRunner`, конструктор `(opts: RunnerOptions & { server: AppServer })`; `export function permissionToCodex(mode: PermissionMode): { approvalPolicy: AskForApproval; sandbox: SandboxMode }`.

Поведение (все пункты — тесты на фейке):
- Тред создаёт `index.ts` заранее (`thread/start`, задача 9) и передаёт его id как `sessionId`; раннер `thread/start` не делает. `threadLoaded: true` — тред только что создан, сразу `turn/start`; иначе перед первым ходом один раз `thread/resume` с `threadId` (`cwd`, `model`, `approvalPolicy`, `sandbox`).
- `send`: `turn/start` с `input` (`{type:'text', text, text_elements: []}`; картинки пишутся во временный файл в `<DATA_DIR>/codex-home/tmp/` → `{type:'localImage', path}`), `effort`, `serviceTier`, `approvalPolicy`, `sandboxPolicy` — настройки, актуальные на момент хода. Идущий ход дополняется через `turn/steer` с `expectedTurnId`.
- Статус: `turn/started` → `running`; `turn/completed` → `idle` (+ событие `turn_end` с `result` и `text` последнего `agentMessage`; ошибка/`failed` → `isError`, очередь на паузу); висящий запрос → `requires_action`.
- Поток в формате Claude: `item/started(agentMessage|reasoning|…)` → `{k:'start'}`/`{k:'block', i, type, name}`; `item/agentMessage/delta`, `item/reasoning/*Delta`, `item/commandExecution/outputDelta` → `{k:'d', i, t}` с той же склейкой и сбросом раз в 40 мс; `item/completed` → `{k:'stop'}`. Типы блоков: `text`, `thinking`, `tool_use` (имя — как в задаче 6).
- `interrupt`: `turn/interrupt`, висящие запросы отклоняются (`decline`), очередь на паузу, `lastResult.interrupted = true`.
- Очередь (`enqueue`/`sendQueued`/`cancelQueued`/`hasQueue`, пауза при остановке/ошибке) — те же правила, что в `Runner` (скопировать поведение; существующие тесты очереди в `runner.test.ts` — образец).
- `setModel`/`setEffort`/`setFast`/`setPermissionMode` только обновляют настройки (применяются со следующего хода) и шлют `runner`; `permissionToCodex`: `default` → `untrusted` + `workspace-write`; `acceptEdits` → `on-request` + `workspace-write`; `plan` → `on-request` + `read-only`; `bypassPermissions` → `never` + `danger-full-access`; прочие режимы Claude для Codex не предлагаются.
- Быстрый режим: `state.fast = {state:'on'|'off'}` по `serviceTier` из `model/list` (значение для «быстрого» уровня берётся из `serviceTiers` модели; задача 9).
- `close` закрывает ожидающие запросы; упавший app-server (`onExit`) → `status: 'error'`, `state.error`, `onExit`.
- `supportedCommands()` → `skills/list` в формате `SlashCommand`; `supportedModels()` — задача 9; `planUsage()` — задача 9; `hasBackgroundWork` всегда `false`; `/compact` обрабатывается в `send`: текст, равный `/compact`, → `thread/compact/start`, статус `compacting`.

- [ ] **Шаг 1: Тесты** (по пунктам выше; имена вида `codex runner: send starts a turn with current settings`, `…: steer when busy`, `…: interrupt declines pending and holds queue`, `…: server crash marks error`, `…: /compact starts compaction`, `permissionToCodex maps all four modes`).
- [ ] **Шаг 2: Реализация** `CodexRunner`.
- [ ] **Шаг 3: Запуск:** `node --test src/codex/runner.test.ts` → PASS; `npm run typecheck`.

### Task 5: Запросы разрешений и вопросы пользователю

**Файлы:** править `server/src/codex/runner.ts`, `server/src/codex/runner.test.ts`

**Интерфейсы:** потребляет `PendingRequest`, `PermissionDecision` (из `runner.ts`).

- Запросы сервера → `PendingRequest`:
  - `item/commandExecution/requestApproval` → `toolName: 'Bash'`, `input: {command, description: reason}`, `blockedPath` пусто;
  - `item/fileChange/requestApproval` → `toolName: 'Edit'`, `input` с путями из элемента;
  - `item/permissions/requestApproval` → `toolName: 'Permissions'`, `input` — запрошенные права (сеть/файлы), `decisionReason`;
  - `item/tool/requestUserInput` → `toolName: 'AskUserQuestion'`, `input.questions` в формате карточки Claude (текст вопроса, варианты, `multiSelect`); ответ — `answers` по `id` вопроса (карточка отвечает по тексту вопроса — раннер хранит соответствие текст → id);
  - `mcpServer/elicitation/request` — как вопрос с `AskUserQuestion`, отказ → `decline`.
- `respond`: `allow` → `accept`; `allow_always` → `acceptForSession`; `deny` → `decline`; `canAlwaysAllow = true` для команд и правок.
- Ход прерван/закрыт — висящие запросы отвечают `cancel`.

- [ ] **Шаг 1: Тесты:** `…: command approval becomes a Bash pending request and accept answers the server`, `…: allow_always answers acceptForSession`, `…: user input answers map back to question ids`, `…: interrupt cancels open approvals`.
- [ ] **Шаг 2: Реализация, запуск тестов, typecheck.**

### Task 6: История Codex-чата в формате `ClientItem`

**Файлы:**
- Создать: `server/src/codex/history.ts`, `server/src/codex/history.test.ts`
- Править: `server/src/transcripts.ts` (вынести тип `HistoryIndex` — публичный интерфейс `SessionIndex`), `server/src/index.ts` (`sessionIndex(id)` выбирает индекс по движку)

**Интерфейсы:**
- Потребляет: `AppServer`, `ClientItem`, `WindowResult`, `ToolResult` (описаны в `transcripts.ts`).
- Производит: `export interface HistoryIndex` с теми же публичными членами, что у `SessionIndex` (`total`, `resultCount`, `epoch`, `update(): Promise<UpdateResult> | UpdateResult`, `window(o)`, `itemsFrom(seq)`, `readToolResults(ids, limit?)`, `fullEntry(uuid)`, `image(uuid, block)`, `resultIdsFrom(n)`) — типы берутся из `transcripts.ts`; `export class CodexHistory implements HistoryIndex` с конструктором `(server: AppServer, threadId: string)` и методом `push(notification)`, добавляющим завершённый элемент без чтения всего треда.
- Отображение элементов (имена инструментов — те, что понимают рендереры в `MessageRow.tsx`; исполнитель сверяет входные поля по рендерерам):
  `userMessage` → `kind:'user'`; `agentMessage` → блок `text`; `reasoning` → `thinking`; `commandExecution` → `tool_use` `Bash` `{command}` + результат (`aggregatedOutput`, `isError` при ненулевом коде); `fileChange` → `Edit`/`Write` с путями; `mcpToolCall` → `tool_use` `mcp__<server>__<tool>`; `webSearch` → `WebSearch`; `plan`/todo → `TodoWrite`; `contextCompaction` → `kind:'compact'`; `collabAgentToolCall`/`subAgentActivity` → `tool_use` `Task` с текстом активности.
- Источник полной истории: `thread/read` (с ходами и элементами); обрезка вывода — тем же лимитом, что у Claude-результатов (`readToolResults(ids, limit)`).

- [ ] **Шаг 1: Тесты** на фикстурах ответов `thread/read` (положить в `server/src/codex/fixtures/`, сняты с живого CLI или построены по сгенерированным типам): порядок и `seq`; пары `tool_use` ↔ результат по `id`; `window({tail:50})`; результат 5 МБ обрезается, `truncated=true`; `push` добавляет элемент и увеличивает `total` без перечитывания.
- [ ] **Шаг 2: Реализация, подключение в `index.ts`** (подписка на события раннера для `push`, `feedCheck` для Codex-чатов вызывается по событиям `item/completed`, а не по `fs.watch`).
- [ ] **Шаг 3: Запуск тестов и typecheck.**

### Task 7: Каталог чатов Codex в сайдбаре

**Файлы:**
- Создать: `server/src/codex/catalog.ts`, `server/src/codex/catalog.test.ts`
- Править: `server/src/index.ts` (`listItems()`, `GET /api/sessions/:id`, rename/archive, `pushSessionDiffs`), `web/src/lib/types.ts` (`SessionItem.engine`)

**Интерфейсы:**
- Производит: `export class CodexCatalog { constructor(server: () => AppServer | null); refresh(): Promise<void>; list(): SessionSummary[]; get(id: string): SessionSummary | undefined; has(id: string): boolean; rename(id, title): Promise<void> }`. `SessionSummary` (из `transcripts.ts`) получает необязательное `engine?: Engine`; для Codex: `title` — `thread.name ?? thread.preview`, `titleSource: 'custom'|'prompt'`, `cost: 0`, `tokens` из последнего `thread/tokenUsage/updated`, `contextTokens` оттуда же, `cwd`, `createdAt`/`updatedAt` в мс.
- `listItems()` объединяет оба каталога, `ListItem.engine` заполнен у обоих; `engineOf(id): Engine` = `state.data.engines[id] ?? (codexCatalog.has(id) ? 'codex' : 'claude')`.
- `thread/list` с `sourceKinds` по умолчанию, `archived` не запрашиваем (архив — наш флаг, как у Claude); обновляется раз в 5 с, пока есть хоть один Codex-чат или Codex настроен; субагентские треды (`parentThreadId != null`) в список не попадают.
- Переименование Codex-чата → `thread/name/set`; архив — `state.data.archived` как есть.

- [ ] **Шаг 1: Тесты** (`thread/list` с двумя тредами, один субагентский): список без субагента; `engine:'codex'`; заголовок; `has/get`; смешанный `listItems` отсортирован по `updatedAt`; переименование вызывает `thread/name/set`.
- [ ] **Шаг 2: Реализация и подключение; typecheck; тесты.**

### Task 8: Вход, лимиты, токены

**Файлы:**
- Создать: `server/src/codex/account.ts`, `server/src/codex/account.test.ts`
- Править: `server/src/index.ts` (маршруты, `bootstrap.codex`, `rate_limit` с полем `engine`), `server/src/usage.ts`

**Интерфейсы:**
- Производит: `export class CodexAccount { constructor(server: () => AppServer | null); status(): Promise<{ installed: boolean; loggedIn: boolean; plan?: string }>; startLogin(): Promise<{ loginId: string; verificationUrl: string; userCode: string }>; cancelLogin(loginId: string): Promise<void>; logout(): Promise<void>; rateLimits(): Promise<CodexLimits | null>; models(): Promise<ModelInfo[]> }`, где `CodexLimits = { primary?: Window; secondary?: Window; plan?: string }`, `Window = { usedPercent: number; resetsAt?: number; windowMinutes?: number }` (поля из `RateLimitSnapshot.primary|secondary`).
- Маршруты (все за авторизацией, как остальные): `GET /api/codex/account`, `POST /api/codex/login` (тип `chatgptDeviceCode`), `POST /api/codex/login/cancel`, `POST /api/codex/logout`.
- `Bootstrap.codex?: { configured: boolean; loggedIn: boolean; limits: CodexLimits | null; models: ModelInfo[]; modes: PermissionMode[] }`; `models()` строит `ModelInfo` из `model/list` (`supportedReasoningEfforts` → `supportedEffortLevels`, `serviceTiers` → `supportsFastMode`).
- Уведомления `account/rateLimits/updated` и `account/updated` перешлются клиентам как `{type:'rate_limit', engine:'codex', limits}`; `thread/tokenUsage/updated` обновляет контекст чата.
- Если CLI не установлен (`codexPath` не существует) — `configured:false`, раннер Codex не регистрируется.

- [ ] **Шаг 1: Тесты** (фейк): `status` без входа; `startLogin` возвращает код и ссылку; `rateLimits` из ответа; `models()` маппинг; `configured:false` без бинаря.
- [ ] **Шаг 2: Реализация и маршруты; typecheck; тесты.**

### Task 9: Создание, возобновление и настройки Codex-чатов на маршрутах

**Файлы:** править `server/src/index.ts`, `server/src/state.ts`; тест — `server/src/codex/routes.test.ts` (по образцу существующих тестов Fastify, если их нет — вызывать функции напрямую, вынеся логику в `chatActions` внутри `index.ts`)

- `POST /api/sessions`: поле `engine` (`'claude'|'codex'`, по умолчанию `lastUsed.engine ?? 'claude'`); `codex` без входа/установки → 409 `{error:'Codex не настроен'|'Нужен вход в Codex'}`; id чата Codex — id треда, известный только после первого `send`: ответ создаёт раннер, `sessionId` приходит событием `runner` и в ответе после `thread/start` (запрос `await`-ит создание треда).
- `POST /api/sessions/:id/send`: для Codex-чата без раннера → `runners.start({engine:'codex', resume: id, cwd: codexCatalog.get(id).cwd})`; `fork` для Codex — `thread/fork`; проверка «открыт в терминале» (`liveProcesses`) только для Claude.
- `POST /api/sessions/:id/settings`: валидирует `effort` по списку выбранной модели движка; `permissionMode` — по `bootstrap.codex.modes`.
- `GET /api/commands?engine=&cwd=`: для `codex` — `skills/list`; `GET /api/bootstrap` отдаёт `lastUsed.engine`.
- `state.data.engines[id] = 'codex'` пишется при создании; `sessionSettings[id].engine` дублирует.

- [ ] **Шаг 1: Тесты:** создание Codex-чата с фейком; 409 без входа; resume пустого раннера; невалидный `effort` → 400.
- [ ] **Шаг 2: Реализация, typecheck, `npm test`.**

### Task 10: Окружение Codex = окружение Claude

**Файлы:**
- Создать: `server/src/codex/env-sync.ts`, `server/src/codex/env-sync.test.ts`
- Править: `server/src/index.ts` (вызов при старте app-server и по `fs.watch` на источниках)

**Интерфейсы:**
- Производит: `export function syncCodexEnv(o: { claudeDir: string; claudeJson: string; codexHome: string }): { instructions: boolean; skills: string[]; mcp: string[] }` и `export function codexConfigArgs(o: { claudeJson: string }): string[]` (аргументы `-c key=value` для запуска app-server).
- Правила:
  - Инструкции: `~/.claude/CLAUDE.md` копируется в `<codexHome>/AGENTS.md` с шапкой «сгенерировано, правки теряются»; проектный `CLAUDE.md` читается через `-c project_doc_fallback_filenames=["CLAUDE.md"]` (проверить имя ключа по `codex` и документации версии 0.164.0).
  - Скиллы: каждый каталог из `~/.claude/skills/*` с `SKILL.md` → симлинк в `<codexHome>/skills/<name>` (имя совпадает); устаревшие симлинки удаляются. Скиллы плагинов Claude не переносятся (записать в итог).
  - MCP: `mcpServers` из `~/.claude.json` (глобальные) → `-c mcp_servers.<name>.command=…`/`args`/`env` (stdio) и `url` (http); серверы с `claude.ai` и без `command`/`url` пропускаются; секреты не логируются.
  - Один источник: повторный `syncCodexEnv` идемпотентен; изменение источника подхватывается при следующем старте app-server (хотя бы по перезапуску процесса при смене хэша — решить в реализации и записать).

- [ ] **Шаг 1: Тесты** во временных папках: инструкции копируются с шапкой; скиллы — симлинки, лишние убираются; MCP → аргументы `-c`; повторный вызов не меняет результат; нет `CLAUDE.md` — нет `AGENTS.md`.
- [ ] **Шаг 2: Реализация, подключение к старту `AppServer` (аргументы `args`), typecheck, тесты.**

### Task 11: Веб — выбор движка, элементы управления, метки, лимиты

**Файлы:** править `web/src/lib/types.ts`, `web/src/lib/store.ts`, `web/src/components/NewChat.tsx`, `ChatControls.tsx`, `ChatHeader.tsx`, `Sidebar.tsx`, `RateLimits.tsx`, `SettingsPage.tsx`, `ChatView.tsx` (только чтение `engine`)

- `types.ts`: `Engine`, `SessionItem.engine?`, `SessionSettings.engine?`, `Bootstrap.codex?`, `RunnerState` без изменений; `EffortLevel = string`.
- `NewChat`: переключатель «Claude / Codex» (вторая кнопка видна, только если `bootstrap.codex?.configured`; если нет входа — подсказка «Войти в Codex» → `SettingsPage`); выбор меняет список моделей, эффортов, режимов и быстрый режим; запоминается в `lastUsed`.
- `ChatControls`: списки моделей/эффортов/режимов берутся из данных движка чата; переключатель быстрого режима показывается, если модель поддерживает; в Codex-чате счётчик сброса кеша и стоимость скрыты, вместо стоимости — токены.
- `Sidebar`/`ChatHeader`: небольшая метка «Codex» у Codex-чатов.
- `RateLimits`: два блока (Claude и Codex) одновременно, Codex — `primary`/`secondary` окна.
- `SettingsPage`: раздел Codex: статус, «Войти» (показать код и ссылку для кода устройства, опрос `GET /api/codex/account`), «Выйти».
- iOS: все поля ≥16px, кнопки не внутри прокручиваемых блоков (правила из `CLAUDE.md`); копирование — только `copyText`/`copyWithToast`.

- [ ] **Шаг 1:** изменения; `cd web && npm run build` без ошибок.
- [ ] **Шаг 2: Живая проверка тестовым экземпляром** (см. `CLAUDE.md`, «Тестирование, не трогая прод»): на фейковом app-server — создать Codex-чат, увидеть ответ потоком, карточку разрешения, историю после перезагрузки страницы, метку в сайдбаре; затем Claude-чат работает как раньше. Тестовые чаты удалить.

### Task 12: Планировщик, CLI и Telegram-бот

**Файлы:** править `server/src/schedules.ts`, `server/src/schedule-cli.ts`, `server/src/chatbot.ts`, `server/src/index.ts` (`launchScheduled`, `createFromBot`), `web/src/components/` (форма задачи), `.claude/skills/scheduling-tasks/SKILL.md` (описание флага `--engine`)

- Движок задачи — `ScheduledTask.settings.engine` (поле уже входит в `SessionSettings`): `cleanSettings` пропускает его; `launchScheduled` запускает раннер с этим движком; задача с Codex при отсутствии входа не запускается и даёт `lastRun.error`.
- `claude-web schedule add|edit --engine claude|codex` (по умолчанию `claude`); `list` показывает движок.
- Форма задачи: выбор движка рядом с моделью.
- Чат-бот: шаг создания чата получает кнопку «Claude / Codex», только если Codex настроен; события `runner`/`turn_end` Codex-раннера обрабатываются как у Claude (проверка: раннер даёт `text` в `turn_end`); карточки запросов разрешений и вопросов — по `toolName` (`Bash`, `Edit`, `AskUserQuestion`, `Permissions`).

- [x] **Шаг 1: Тесты:** `schedules`: задача с `engine:'codex'` запускает фабрику Codex; без входа — `lastRun.error`; бот: фейковый `fetch` (Bot API) + фейковый Codex-раннер — кнопка движка; `turn_end` пересылается; запрос на команду приходит карточкой и ответ доходит до `respond`.
- [x] **Шаг 2: Реализация, `npm test`, typecheck.** Проверка CLI: тестовый экземпляр с `CLAUDE_WEB_CONFIG_DIR` и `CLAUDE_WEB_DATA_DIR` (иначе команда меняет боевые задачи).

### Task 13: Документация и финальная проверка

**Файлы:** править `README.md`, `CLAUDE.md` (подводные камни: свой `codex-home`, типы протокола, закреплённая версия, фейковый app-server, лимиты по подписке), `deploy/` (запуск `install-codex.sh` в инструкции)

- [x] **Шаг 1:** `cd server && npm run typecheck && npm test`; `bash deploy/tests/codex-install.test.sh`; `cd web && npm run build`.
- [ ] **Шаг 2:** одна живая проверка пользователем: `deploy/install-codex.sh`, вход по коду устройства в разделе Codex, один короткий чат (проверить, что вход по коду устройства включён в ChatGPT-аккаунте); результат записать в итог.
- [x] **Шаг 3:** прогон ревью всей ветки (`reviewer`), правки по замечаниям.
- [ ] **Шаг 4 (последним):** `claude-web restart`. Не выполнять без отдельной просьбы пользователя (указание при передаче задач12–13).

---

Финальные автоматические проверки: server typecheck, 313/313 тестов; install8/8; web build в изолированной копии; новые тесты15 последовательных/8 параллельных; ревью всей ветки PASS. Шаг2 остаётся живой проверкой пользователя, шаг4 — только по его отдельной просьбе. Подробности: `.superpowers/sdd/2026-10-25-codex-engine/task-13-report.md`.

## Самопроверка по спеке

- Выбор движка, привязка к чату: задачи 3, 9, 11. Ответы потоком, показ работы: 4, 6. Разрешения и вопросы: 5. Остановка, дополнение хода, очередь, картинки: 4. Голос: работает без изменений (текст попадает в `send`) — проверяется в 11.
- Сайдбар (список, история, переименование, архив): 6, 7. Сжатие, скиллы, модель/эффорт, быстрый режим: 4, 8, 9. Планировщик и бот: 12. Вход по подписке, лимиты, токены: 8. Окружение (инструкции, скиллы, MCP): 10. Субагенты — только показ: 6.
- Не делаем (по спеке): переключение движка в чате, общая история, доллары, счётчик кеша и фоновые задачи Claude для Codex.
