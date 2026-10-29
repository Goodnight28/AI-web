# Company usage screens implementation plan

> **For agentic workers:** Use superpowers:executing-plans to implement inline.

**Goal:** Remove the sidebar expenses button; each company's limit panel opens its own expenses screen, including Codex.

**Architecture:** Reuse UsagePage and the report aggregator for both engines. Extend the existing incremental Codex rollout reader with hourly per-model buckets, preserving recorded prices and avoiding allocation of lifetime usage to the last active day.

**Tech Stack:** Node 24 TypeScript, node:test, React/Vite.

**Spec:** User request in this conversation: expenses open from each company's limits; add the missing Codex expenses screen.

## Global constraints

- Work in place: the Codex implementation is uncommitted in this checkout; preserve all existing work.
- Reuse existing prices, report sections and 7/30/90 day controls. Dollar amounts represent API equivalents, as in existing chat costs.
- Keep /usage working for Claude; /usage/codex opens Codex. Display only the selected provider's limits and usage.
- Build frontend, typecheck server, run tests; graceful `claude-web restart` is the final action.
- No commits of this mixed WIP checkout.

## Review focus

- Correct dates across timezones; old activity excluded even if its chat was recently updated.
- Repeated cumulative usage does not double count; model changes retain historical prices.
- Partial/malformed rollout records and files without timestamps do not break reports.
- Switching providers or periods cannot display a stale response.
- Limit panels remain accessible by keyboard and touch and close the mobile menu.

### Task 1: Codex report data

**Files:** `server/src/codex/usage.ts`, `server/src/codex/catalog.ts`, `server/src/usage.ts`, `server/src/index.ts`, related tests.

**Interfaces:** CodexUsageReader keeps hourly model buckets; CodexCatalog.usageRows() yields the existing report row shape. usageReport accepts either catalog and a provider-specific rateLimits snapshot.

- [x] Add failing tests for dated per-model deltas, duplicate records, incremental append/restart and timezone/period aggregation.
- [x] Run focused tests and observe missing behavior.
- [x] Implement buckets, catalog adapter and engine-aware /api/usage.
- [x] Run focused tests and server typecheck.

### Task 2: Navigation and screen

**Files:** `web/src/components/RateLimits.tsx`, `Sidebar.tsx`, `UsagePage.tsx`, `web/src/App.tsx`, `web/src/lib/router.ts`, `web/src/styles.css`.

**Interfaces:** UsagePage receives engine; limit links navigate to /usage or /usage/codex.

- [x] Remove footer expense button; make each company's panel a focusable link with active styling.
- [x] Reuse report sections for Codex and show its subscription limits and pricing footnote.
- [x] Cancel obsolete report responses and reset state when provider changes.
- [x] Run full server tests, frontend build and browser checks for desktop/mobile navigation.
- [x] Review changes and request graceful restart.

## Verification record

- Server typecheck and frontend production build passed.
- Full server suite: 345 tests passed; includes dated model deltas, cache isolation, timezone grouping, the Codex catalog/report integration and actual Fastify route injection.
- Desktop and 390px mobile browser checks passed with mocked API/WebSocket: company navigation, keyboard/touch links, selected limits, removal of the footer button, period response races, back navigation, error handling and screen width. Screenshots: /tmp/company-usage-desktop.png and /tmp/company-usage-mobile.png.
- Reviewer found two issues, both reproduced before fixing: cold start could return zero expenses; fresh report limits could be hidden by old bootstrap data. The route now starts Codex and waits for the catalog; the report records fresh limits in shared state, preserving subsequent live updates. Regression checks passed after fixes.
- Route registration extracted to server/src/usage-routes.ts to verify cold start and provider isolation with Fastify injection.
- Existing sidebar loading placeholders were edited concurrently by another task; preserved them while adding links.
- No commits; existing unrelated WIP preserved. Graceful restart requested as the final action.
