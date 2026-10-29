# Codex capacity recovery implementation plan

> Execute inline using superpowers:executing-plans and test-driven-development.

**Goal:** Continue Codex chats automatically after model capacity failures.

**Spec:** User-approved behavior in chat: retry the same model after 15, 30, 60, 120, 240, and 480 seconds. Once the model makes progress, a later capacity error starts at 15 seconds again. Preserve context, provide a countdown and cancellation, cancel pending recovery on new user input, and do not retry unrelated failures.

**Architecture:** Keep recovery in the Codex runner. Expose an optional `capacityRetry: { attempt, retryAt }` in runner snapshots, keeping the runner busy while waiting. Start continuation turns in the same thread with clearly labeled automatic continuation input. Emit final turn completion only when recovery finishes, is cancelled, or exhausts six consecutive attempts without progress. Recognize structured capacity errors and the exact legacy error message. Empty turn starts/user echoes are not progress; nonempty model output and tool actions are.

**Tech stack:** Node TypeScript, node:test, existing fake app-server; React.

## Global constraints

- Same model and thread; never replay the entire original task.
- Six retries without progress; no reset for turn/started, user echoes, or empty items.
- Respect Codex's own `willRetry`; wait for a failed turn before scheduling recovery.
- Stop, new input, closing, and process exit clear pending timers.
- Preserve paused user queues until recovery succeeds; cancellation holds them.
- Existing unrelated edits in this shared checkout must be preserved. Work in place on the existing feature branch, saving baseline copies in `/tmp/claude-web-capacity-baseline`.
- Recovery is in memory, like the existing message queue.

## Review focus

- Duplicate/late completion notifications must not schedule duplicate work.
- A pending dispatch or late output must not resurrect cancelled recovery.
- Partial progress resets backoff even when the same turn fails again.
- Unrelated errors and native transient retries must not trigger continuation.
- Scheduled jobs and bots must see one final completion, not intermediate recoverable failures.

### Task 1: Recover capacity failures in the Codex runner

**Files:** `server/src/codex/runner.ts`, `server/src/codex/runner.test.ts`, `server/src/runner.ts`.

**Interface:** Optional `RunnerState.capacityRetry: { attempt: number; retryAt: number }`.

- [x] Write integration tests for six literal delays, exhaustion, reset after progress, no reset on empty starts, cancellation, queues, duplicate failures, native retries, and unrelated errors.
- [x] Run the new tests and observe failures caused by missing recovery.
- [x] Implement terminal-failure classification, timer/backoff lifecycle, continuation input, progress tracking, and cancellation.
- [x] Run runner tests and server typecheck.

### Task 2: Show waiting and verify the complete behavior

**Files:** `web/src/lib/types.ts`, `web/src/components/ChatView.tsx`.

**Interface:** Consume the same optional `capacityRetry` snapshot.

- [x] Add a live countdown in the existing status line, using the existing Stop control to cancel.
- [x] Run server suite, frontend build, and a focused rendered UI check for countdown/Stop behavior.
- [x] Obtain an independent review, resolve material findings, and run affected checks.
- [x] Request a graceful restart with `claude-web restart` as the final tool step.

## Ledger

### Follow-up: immediate continuation and hidden service messages

User requested a `Продолжить N с.` button on the latest capacity error banner. Clicking skips the pending delay, uses the same continuation input, and cannot duplicate an already starting turn. After cancellation/exhaustion or a server restart, the latest capacity banner still allows manual continuation. Both timed and manual continuation inputs are omitted from live pending messages, failed-send queues, and cold/live history conversion; the model still receives them. The exact existing service text is recognized to also hide messages produced before this follow-up. Ordinary user messages and messages with attachments remain visible.

- [x] Add failing runner/history tests for immediate retry, deduplication, preserved backoff, hidden pending/failed input, cold/live history and ordinary messages.
- [x] Implement the runner action, capacity request handling in the existing send endpoint, and history filtering with shared capacity helpers.
- [x] Add the banner button outside the scrolling error text, with countdown and a fallback label after exhaustion; update mobile/desktop browser checks.
- [x] Run focused tests, full server suite, typechecks, frontend build, independent review, and graceful restart.

- Implementation authorized by the user; no additional approval handoff needed.
- Baseline snapshots saved; no commits of unrelated work.

- Verification: initial recovery tests failed without implementation, then passed. Review found three issues (native queue release, plan/subagent progress, cancellation behind another operation); all were reproduced with failing tests and fixed. Runner suite: 78 passed. Server typecheck and frontend production build passed. Browser countdown/Stop checks: mobile and desktop passed. Independent follow-up review: no material remaining issues.
- Full server suite: 454 passed, 0 failed, 3 optional browser tests skipped; the new optional browser test was run separately (mobile and desktop passed). Graceful restart requested as the final deployment step.

- Follow-up complete: immediate capacity button, exact failed-turn validation on live/cold paths, service input filtered from pending/failed queues and live/cold history. Stale successful turns cannot start hidden work; cancelling cold continuation preserves the verified capacity identity. Regression cases were reproduced failing and fixed; independent review verified fixes. Final server suite: 462 passed, 0 failed, 3 optional browser checks skipped. The updated browser check was run separately: mobile/desktop passed. Server typecheck and frontend production build passed; git diff --check clean. Graceful restart requested as final step.
