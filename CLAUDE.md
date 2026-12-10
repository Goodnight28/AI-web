# Claude Web — заметки для Claude

Веб-интерфейс к Claude Code: `server/` (Fastify + Agent SDK, Node 24 запускает TS без сборки), `web/` (React + Vite).
Работает как systemd **user**-сервис `claude-web` на 127.0.0.1:8787 за Caddy. Инструкция для человека — README.md.

## Перезапуск и деплой

- Скорее всего, ты сам работаешь внутри этого сервиса: процесс Claude из веб-чата живёт в cgroup юнита `claude-web`.
- Перезапускать только `claude-web restart`. Сервер получает SIGUSR2 и завершается, когда ни в одном чате не идёт ответ
  и нет ожидающих разрешений; systemd (`Restart=always`) поднимает его снова. То есть фактически перезапуск случится
  через пару секунд после конца твоего хода — делай его последним шагом.
- Никогда не `systemctl --user restart claude-web` и не перезапуск по таймеру (`systemd-run --on-active`): это обрывает
  ход на полуслове, а при возобновлении Claude Code вставляет синтетический ответ «No response requested.» — пользователь
  видит, будто его проигнорировали.
- Правки только во фронтенде: `cd web && npm run build`, перезапуск не нужен — открытые вкладки сами увидят новую сборку.
- Правки сервера: `cd server && npm run typecheck`, затем `claude-web restart`.
- Юнит: правь `deploy/claude-web.service`, копируй в `~/.config/systemd/user/`, `systemctl --user daemon-reload`.
- Сервис запущен с `NODE_ENV=production`, и чаты из веба его наследуют: голый `npm install` выкидывает devDependencies
  (`tsc`, `vite`) и ломает сборку. Ставить пакеты через `npm install --include=dev`.
- У `dev` нет sudo: всё, что требует root (Caddy, ufw, `/etc/claude-web`), — скриптом в `deploy/`, который запустит пользователь.
  Единственное исключение — `sudo claude-web-access on|off <id>` (переключатели сайтов и Tailscale в сайдбаре). Сам их не
  трогай без просьбы пользователя: это доступ к серверу снаружи.
- Переключатели: логика root — `deploy/claude-web-access` (тесты `bash deploy/tests/access.test.sh`, `deploy.test.sh` —
  без root, на подменённом корне и заглушках команд), состояние для веба — `server/src/access.ts` (`npm test` в `server/`).
  Переключение не должно трогать конфиг Caddy: reload Caddy рвёт вебсокеты чатов и терминалов.

## Тестирование, не трогая прод

- Второй экземпляр: `CLAUDE_WEB_CONFIG_DIR` и `CLAUDE_WEB_DATA_DIR` на временную папку, в ней `config.json`
  `{"port":8788,"host":"127.0.0.1","disableIpAllowlist":true,"publicOrigins":["http://127.0.0.1:8788"]}` и `auth.json`
  из `hashPassword` / `generateTotpSecret` (`server/src/crypto.ts`); код 2FA — `totpAt(secret, currentStep())`.
- Фронтенд без деплоя: `WEB_DIST` считается от `server/src`, поэтому копия `server/src` + `package.json` в `/tmp/x/app/server`
  (`node_modules` — симлинком) и `vite build --outDir /tmp/x/app/web/dist` дают тестовую сборку, не трогая открытые вкладки.
  `CLAUDE_CONFIG_DIR` на временную папку изолирует чаты: фейковый транскрипт в `<dir>/projects/-tmp-…/<uuid>.jsonl`
  виден только тестовому экземпляру, и у пользователя в сайдбаре ничего не появляется.
- Вход через API: `POST /api/auth/login` с заголовками `origin` и `x-cw: 1`; cookie помечена Secure, поэтому по http
  её надо передавать вручную из `set-cookie`.
- Повторный вход тем же кодом 2FA в пределах 30 с отклоняется — между тестовыми входами ждать 31 с.
- Браузер: chrome-headless-shell (zip с storage.googleapis.com/chrome-for-testing-public). `unzip` нет — распаковывать
  python zipfile (`@puppeteer/browsers install` поэтому падает); недостающие библиотеки — `apt-get download` + `dpkg -x`
  → `LD_LIBRARY_PATH`. headless shell всегда отдаёт `hover: none`, даже на десктопном вьюпорте. Тапы — через
  `Input.dispatchTouchEvent` (`touchStart` + `touchEnd`): `Input.synthesizeTapGesture` не порождает `click`.
- Модель в тестах — haiku. Тестовые чаты удалять: `~/.claude/projects/-tmp-*` видны у пользователя в сайдбаре. Чат без
  явного cwd попадает в `-home-dev` рядом с настоящими — перед удалением проверить содержимое. Удалять после остановки
  тестового сервера: процесс Claude при выходе дописывает служебные строки и заново создаёт папку.
- Пользователь сидит с iPhone (Chrome на iOS — это WebKit). Кнопки поверх прокручиваемых блоков (`overflow: auto`)
  там ненадёжны — на тач-экранах выносить их из области прокрутки. Копирование — только через `copyText` /
  `copyWithToast` (`web/src/lib/markdown.ts`): там запасной путь для iOS и честный ответ, если браузер отказал.
- iOS Safari нельзя проверить в headless Chrome (автозум на полях, sticky hover) — такие вещи решать правилами
  (все поля ≥16px на тач-экранах, `maximum-scale=1`) и просить пользователя проверить на телефоне.
- Не переименовывать настоящие чаты пользователя в тестах: переименование пишет в файл транскрипта.
- Тестовому экземпляру — `XDG_DATA_HOME` на временную папку: иначе корзина файлового менеджера общая с пользователем.
- `claude-web schedule` ходит в сервер через сокет `<CLAUDE_WEB_DATA_DIR>/control.sock`: без `CLAUDE_WEB_CONFIG_DIR` и
  `CLAUDE_WEB_DATA_DIR` тестового экземпляра команда меняет задачи пользователя на боевом сервере.
- Скиллы проверять прогоном `claude -p … --no-session-persistence` (иначе чат прогона появится в сайдбаре) с узким
  `--allowedTools`; переменные тестового экземпляра в окружении.
- Останавливать тестовый сервер по pid, не `pkill -f`: боевой процесс тоже `node src/index.ts`, а шаблон с путём
  совпадает и с командной строкой твоей же оболочки.

## Подводные камни

- Codex (`server/src/codex/`): CLI **0.164.0** закреплён в `version.ts`, устанавливается целиком (включая
  `codex-code-mode-host` и `codex-resources`) через `bash deploy/install-codex.sh`. Одного `bin/codex` недостаточно.
  Типы протокола обновлять тем же CLI: `cd server && npm run codex:types` (с временным `CODEX_HOME`).
  Боевой app-server всегда с `CODEX_HOME=<DATA_DIR>/codex-home`, не `~/.codex`. Живые эксперименты — только с временным
  `CODEX_HOME`; токены / `auth.json` не копировать и не логировать. Вход пользователя — «Настройки → Codex», код устройства.
  Тесты — на `fake-appserver.ts`: массив последовательных шагов либо `{mode:'byMethod', handlers:{...}}`;
  `FAKE_APPSERVER_LOG` пишет протокол, поэтому только тестовые значения, без настоящих секретов.
  Лимиты Codex — по подписке ChatGPT; долларов нет. Уровни усилия и fast берутся из `model/list`.
  Инструкции: глобальный CLAUDE.md → симлинк AGENTS.md в codex-home; проектный CLAUDE.md — запасное имя (AGENTS.md главнее).
  Память: первые 200 строк (до 32 КиБ) MEMORY.md выбранного cwd при создании чата; текущие индекс/заметки читать у Claude.
  При resume/fork CLI сохраняет прежний developer-message, не обновляет его из config; старым чатам индекс не добавляется.
  Скиллы: глобальные и включённых пользовательских плагинов симлинками, проектные через extraRoots.
  Отдельная версия скиллов того же плагина Codex отключается через skills.config треда, если все ссылки созданы.
  MCP: глобальные и `projects[cwd]` из `.claude.json`, секреты только через `config` треда, не аргументы процесса.
  Не переносятся `.mcp.json`, SSE, коннекторы claude.ai, `@`-импорты, хуки и агенты; наследования от родительских папок нет.
  Планировщик хранит движок
  в `ScheduledTask.settings.engine`; старые задачи без него — Claude. Для тестов CLI обязательно свои config/data dirs.

- Голосовой ввод (`server/src/voice.ts`, `server/whisper_worker.py`, `web/src/lib/voice.ts`): пока нет файла
  `<DATA_DIR>/whisper/ready` (его создаёт `deploy/install-whisper.sh`), `bootstrap.voice` ложно и микрофона в вебе нет.
  Тестовому экземпляру дать свою папку `whisper` с симлинками на `venv` и `models` настоящей и пустым `ready`:
  `tmp` внутри папки сервер стирает при старте воркера, общий `tmp` порвал бы запись боевого сервера.
  Звук идёт сырым PCM (`ScriptProcessor`, без `MediaRecorder`): формат записи в iOS и Chrome разный, а серверу нужен один.
  `Permissions-Policy` в `index.ts` должен разрешать `microphone=(self)`, иначе `getUserMedia` молча отказывает.
  Слова, которые модель путает (английские термины), — в `PROMPT` в `whisper_worker.py`; проверено A/B на синтезированной
  речи: слова из подсказки пишутся верно, без неё — по-русски на слух. Работает после перезапуска процесса распознавания.
  Запись режется по паузам (`web/src/lib/voice-chunker.ts`, `voice-session.ts`): готовые фразы уходят на сервер, пока идёт запись, и в
  конце остаётся только хвост; конец уже распознанного текста идёт как контекст для следующего куска (`?prefix=N` в `/api/transcribe`).
  Словарь (`server/src/voice-dictionary.ts`, файлы в DATA_DIR): `voice-log.jsonl` — каждая распознанная фраза (только текст, звук не хранится),
  `voice-replacements.json` — правила «услышано → нужно» после распознавания (подхватываются сразу), `voice-terms.txt` — слова в подсказку
  Whisper (воркер читает при старте; в подсказке остаётся ~220 токенов, поэтому список короткий).
  Приоритет воркера (nice -20) — `deploy/enable-whisper-priority.sh` от root; замеры: 4 потока быстрее 6 и 8, `beam_size` < 5 и whisper.cpp не лучше.
  Проверка без микрофона: chrome-headless-shell с `--use-fake-device-for-media-stream --use-file-for-fake-audio-capture=x.wav`
  (русскую речь для wav дал `espeak-ng -v ru`, скачанный через `apt-get download` + `dpkg -x`).

- Очередь сообщений (`Runner.enqueue`, `waiting` в `server/src/runner.ts`): живёт в памяти сервера, в CLI уходит по одному на
  `session_state_changed: idle` / `result`. «Стоп» и ход с ошибкой ставят её на паузу (`queueHeld`), `send()` снимает паузу.
  Чат с очередью не закрывается по простою и не отдаёт место новому чату; но `claude-web restart` не ждёт чат на паузе —
  его очередь пропадёт. Новому процессу очередь не нужна: первое сообщение всегда идёт сразу.
- Чат между ходами с фоновой задачей (`background_tasks_changed`, без `ambient`) не закрывается по простою и не
  отдаёт место новому чату: закрытие убило бы задачу, и чат не проснулся бы. Перезапуск сервера его не ждёт.

- Чат-бот (`server/src/chatbot.ts`, разметка — `tgformat.ts`): финальный текст хода приходит в событии `turn_end`
  (`text` из SDK `result`), в вебсокеты он не уходит. Проверять без настоящего бота — подменой `globalThis.fetch`
  с имитацией Bot API и фейковыми runner'ами; настоящий бот появляется после `claude-web chatbot`.

- Стоимость чата: Claude Code пишет `cost-state` в транскрипт только при выходе процесса. До этого сервер оценивает
  её по токенам и прайсу `server/src/pricing.ts` (с реальными `costUSD` сходится до цента) — новые модели вписывать туда.
- `getContextUsage()` из SDK врёт в режиме сводки — контекст берётся из usage в транскрипте, после сжатия —
  оценка `postTokens` + базовые токены (system + tools).
- Идущий ответ (`StreamText` в `ChatView.tsx`, `web/src/lib/streamSplit.ts`) рендерится кусками: завершённые абзацы парсятся
  один раз, заново — только хвост. Раньше на каждой порции (25 раз в секунду) парсился весь текст, и на длинном ответе
  главный поток страницы был занят на 70–90% (при замедлении процессора в 6 раз). Не возвращать целиком в один `renderMarkdown`.
- Долгое нажатие на кнопку отправки (`Composer.tsx`): на touch-событиях, а не pointer — iOS отменяет pointer, когда удержание
  превращается в системный жест. Подложка всплывающего меню закрывается по `touchend` с `preventDefault`: после
  `touchstart`/`click` касание «проваливается» и нажимает то, что под подложкой (так открывалось боковое меню).
- Селекторы стора (`useSyncExternalStore`) не должны возвращать новые объекты — иначе бесконечный ререндер.
- Virtuoso: при подгрузке истории `firstItemIndex` уменьшается ровно на число добавленных строк (строки ≠ items,
  шаги работы схлопываются в группы).
- Fast mode тарифицируется как extra usage; на аккаунте пользователя extra usage выключен, поэтому CLI через ~1,5 с
  сбрасывает его с причиной `extra_usage_disabled` — это не баг.
