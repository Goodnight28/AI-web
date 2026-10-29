# Codex dollar cost implementation plan

> **For agentic workers:** Use superpowers:executing-plans to implement this plan inline.

**Goal:** Show Codex chat cost in dollars in the header and sidebar, as for Claude, without an approximation marker.

**Architecture:** Calculate the API price of each recorded token increment using its recorded model. Read the Codex JSONL rollout incrementally during catalog refreshes, so existing chats and server restarts retain their cost without a second persistence format. Keep live context notifications and existing Claude accounting intact.

**Tech Stack:** Node 24 TypeScript, node:test, React/Vite.

**Spec:** User approved the proposed API dollar equivalent and explicitly requested no approximation marker.

## Global Constraints

- Preserve existing unrelated changes in this WIP checkout; implement in place because Codex itself is uncommitted here.
- No actual dollar billing is implied by the calculation; document that distinction in README, without adding UI copy.
- Use official OpenAI model rates checked on 2026-10-25: https://developers.openai.com/api/docs/pricing and individual model pages.
- Do not change subscription limits, user chats, authentication, or account settings.
- No automatic commit of existing WIP files. Frontend build and server typecheck are required; use only `claude-web restart` as the last step.

## Review Focus

- Cached input and reasoning output must not be charged twice.
- Repeated cumulative token events must not increase cost.
- Model changes must not reprice previous requests.
- Restart, partial final lines and file replacement must recover the same sum.
- Requests over 272,000 input tokens use their applicable long-context rates; cumulative chat totals must not trigger this tier.

### Task 1: Price and read Codex usage

**Files:** Create `server/src/codex/pricing.ts`, `server/src/codex/usage.ts` and their tests.

**Interfaces:** `estimateCodexCost(model, usage, serviceTier?)` accepts Codex snake_case usage; `CodexUsageReader.read(file, fallbackModel?)` returns a copied usage snapshot or undefined for an unreadable rollout. `retain(paths)` drops deleted paths from its cache.

- [x] Write failing tests for rates, caching, reasoning, long context, repeated events, model changes, restart and partial/replaced files.
- [x] Run tests and observe failures before implementation.
- [x] Implement the price table and incremental reader, ignoring malformed lines and incomplete trailing records.
- [x] Run `node --test src/codex/pricing.test.ts src/codex/usage.test.ts` in server; 8 passed.

### Task 2: Display and retain cost

**Files:** Modify `server/src/codex/catalog.ts`, `server/src/codex/catalog.test.ts`, `web/src/components/ChatHeader.tsx`, `web/src/components/Sidebar.tsx`, `README.md`.

**Interfaces:** Existing `SessionSummary.cost` and `SessionSummary.tokens.cost` carry the calculated value. Existing live token/context updates continue to work.

- [x] Write and run a failing catalog test: historical cost loads before notification, survives refresh, and live notifications preserve it.
- [x] Load rollout usage during catalog refresh, using bounded concurrent reads; show `money(cost)` for both engines in header and sidebar.
- [x] Document the dollar equivalent in README.
- [x] Run relevant tests, server typecheck, full server tests and frontend build; 40 focused / 331 full tests passed, typechecks and build passed. Corrected an unrelated test's `.map(JSON.stringify)` callback signature to unblock server typecheck.
- [x] Review own changes, then request the graceful restart as the final tool action.

## Verification record

- Reviewer: no findings; independently ran all 40 focused tests.
- Read-only check of 5 existing rollouts: all priced successfully, first pass completed in 63 ms.
- Browser check of built app with mocked API/WebSocket: desktop and 390px mobile both show `$12.34` in the header and sidebar, with no marker and no page errors. No real chats were opened or changed by this check.
- No commit: existing checkout contains unrelated uncommitted work.

## Follow-up: applied fast mode

User asked whether fast and long-context pricing are included. Long-context pricing was already covered; a real-rollout check found that CLI 0.164.0 writes speed in `event_msg/thread_settings_applied`, while `turn_context` omits it. The reader now uses applied settings and retains the tier across contexts, with explicit default/null clearing it. Regression test reproduces the missing multiplier, covers fast on/off, fast plus long context, and restart restoration.

Verification: new regression observed failing at 0.00194 vs expected 0.00388 before the fix; all 41 focused tests and server typecheck passed after it. Graceful restart requested; existing rollout history is recalculated on startup.
