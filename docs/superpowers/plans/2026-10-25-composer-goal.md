# Composer and Goal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Ship approved composer A, persistent Codex goals and always-available context controls.
**Architecture:** Use native thread/goal APIs and notifications, reflected in runner snapshots. Keep goal controls in their own component; reuse existing send/compact paths. Adapt the existing composer rather than replace its recording and queue behavior.
**Tech Stack:** TypeScript, Node 24, Fastify, React, Vite, node:test, Playwright.
**Spec:** `docs/superpowers/specs/2026-10-25-composer-goal-design.md`

## Global Constraints
- Preserve existing uncommitted user work; isolated worktree is overlaid with the original current sources and compared to a baseline when transferring changes.
- No new dependencies. No production chats or credentials in tests.
- No explanation below “Сжать контекст”. Goal continuation is native, not a web loop.
- Touch fields ≥16px. Preserve iOS clipboard/long press behavior and streaming segmentation.

## Review Focus
- Goal notifications beating API responses must not revert newer state; deleted goals must disappear.
- Reloading an inactive chat restores goal state without starting work from a GET.
- Creating/editing/pausing a goal must use explicit user provenance and preserve unspecified budget/status.
- New-chat unknown context must expose 1M without inventing current usage.
- Busy compact requests and failed requests must not discard drafts, send duplicate commands, or leave permanent spinners.

### Task 1: Native Goal lifecycle
Files: new `server/src/codex/goals.ts`, `goals.test.ts`; modify `runner.ts`, `runner.test.ts`, `chats.ts`, `chats.test.ts`, `server/src/index.ts`, `server/src/runner.ts`.
Interfaces: `GoalUpdate { objective?: string; status?: 'active'|'paused'; tokenBudget?: number|null }`; runner `getGoal`, `setGoal`, `clearGoal`; state `goal?: ThreadGoal|null`.
- [x] Tests first: goal validation/routes, origin user, notifications/current counters, stale GET, restore without resume, active-goal runner retention, new-chat staging.
- [x] Implement validated GET/POST/DELETE goal routes and runner state synchronization. Keep active goals from idle eviction. Native app-server owns continuation.
- [x] Run `node --test src/codex/goals.test.ts src/codex/runner.test.ts src/codex/chats.test.ts`.

### Task 2: Composer, context and goal UI
Files: new `web/src/components/GoalControl.tsx`, optional helper `web/src/lib/goal.ts`; modify `ChatControls.tsx`, `Composer.tsx`, `NewChat.tsx`, `ChatView.tsx`, `icons.tsx`, `styles.css`, `types.ts`, `format.ts`; relevant regression tests.
- [x] Tests first for goal display/status transitions and context decision logic.
- [x] Always render context control and Codex 1M; add compact action with busy/error handling, no description below button.
- [x] Implement goal editor, new-chat draft, real goal load/live updates, desktop strip and mobile compact button.
- [x] Apply A layout, inner square, snowflake, preserve effort track and remove reset button; unknown labels fall back safely.
- [x] Run targeted tests and both typechecks; browser-check actual application at mobile and desktop widths with fake APIs.

### Task 3: Review, transfer and deploy
- [x] Run full server tests and frontend build in isolation; fresh reviewer checks only this task's delta against baseline.
- [x] Resolve findings, verify final affected tests. Transfer only changed files after checking original baseline hashes; preserve unrelated ongoing edits.
- [x] Server typecheck and frontend production build; `claude-web restart` as final action. Report concise outcome and any phone-only validation limitation.
