# Login Browser Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Work inline, with one fresh reviewer at the end.

**Goal:** Встроенный вход в Claude/Codex и согласованный экран настроек.
**Architecture:** Временная браузерная среда; независимый менеджер жизненного цикла; адаптеры штатной авторизации; защищённый WebSocket; общий модальный интерфейс noVNC.
**Tech Stack:** Node 24, Fastify, React/Vite, Chromium, Xvfb, x11vnc, noVNC 1.7.0.
**Spec:** docs/superpowers/specs/2026-10-25-login-browser-design.md

## Global Constraints
- Только свой домен для клиента noVNC; версия 1.7.0; без секретов/ввода в журналах.
- Один вход, 10 минут, привязка к веб-сессии, очистка всех временных ресурсов.
- Существующие незакоммиченные изменения сохранять; работа в текущей feature-ветке, поскольку они включают необходимый движок Codex. Не создавать смешанные коммиты.
- Реальные аккаунты не переключать при тестах; перезапуск только штатной командой в конце.

## Review Focus
- Чужая/отозванная веб-сессия и неверный Origin не получают VNC/статус.
- Отмена во время запуска, ранний успех и ошибка запуска освобождают ресурсы.
- Закрытая вкладка/сервер и потеря соединения не оставляют процесс входа навечно.
- Смена уже подключённого аккаунта не считается успехом по старому статусу.
- iPhone: клавиатура, вставка, маленькая высота экрана и тач.

### Task 1: Runtime and lifecycle
**Files:** server/src/login-browser.ts, server/src/login-browser-runtime.ts, server/src/login-browser.test.ts, deploy/install-login-browser.sh.
**Interfaces:** LoginBrowser.start(provider,owner,size), status(id,owner), cancel(id,owner), connect(id,owner), stop(); injectable runtime/provider adapters for tests.
- [x] Write lifecycle tests: exclusivity, owner, cancel while starting, success/failure, expiry, shutdown.
- [x] Run tests and observe RED.
- [x] Implement temporary runtime, loopback VNC with password, graphical browser and cleanup; repeatable installer.
- [x] Verify tests GREEN and real temporary graphical runtime.

### Task 2: Provider adapters and routes
**Files:** server/src/login-providers.ts, server/src/login-browser-routes.ts, server/src/login-providers.test.ts, server/src/login-browser-routes.test.ts, server/src/codex/account.ts, server/src/codex/account.test.ts, server/src/index.ts.
**Interfaces:** provider adapter returns completion/cancel and receives browser launcher; Codex startBrowserLogin(): {loginId,authUrl}; routes /api/login-browser and /api/claude/account/logout.
- [x] Write failing tests for browser-flow Codex early notification and invalid URLs, CLI status mapping and URL capture, route ownership and origin.
- [x] Implement adapters and protected WebSocket tunnel with session revalidation/backpressure; wire shutdown.
- [x] Verify focused tests and server typecheck.

### Task 3: Settings and browser UI
**Files:** web/src/components/SettingsPage.tsx, web/src/components/LoginBrowser.tsx, web/src/lib/novnc.d.ts, web/src/styles.css, web/package.json, web/package-lock.json, web/public/third-party-notices.txt.
- [x] Add pinned noVNC dependency and common modal; iPhone keyboard/paste, retry and cleanup, status polling.
- [x] Replace settings with approved account/theme/device layout and keep device revocation.
- [x] Verify web typecheck and isolated build; browser smoke on desktop/mobile/light/dark.

### Task 4: Final verification and deployment
**Files:** README.md and preceding deliverables.
- [x] Run full server tests, install tests, typechecks, production web build.
- [x] Isolated end-to-end checks using test providers and actual graphical stack; inspect browser network requests.
- [x] Fresh reviewer (read-only); fix significant findings with regression tests.
- [ ] Request normal graceful restart last. Runtime installed; sandbox AppArmor step must be run by user (no sudo available to agent).
