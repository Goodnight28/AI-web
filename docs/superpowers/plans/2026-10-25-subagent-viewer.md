# Subagent viewer implementation plan

> Execute inline with superpowers:executing-plans; review with the existing reviewer agent.

**Goal / accepted spec:** On desktop, show the current chat's subagents at the upper right, with their tasks and statuses. Clicking one opens its updating conversation in a side panel. Support Claude and Codex. Viewing only: no composer, sending, stopping, restarting, or other agent control.

**Architecture:** Separate read-only providers for Claude transcripts and Codex child threads behind parent-scoped GET routes. Reuse HistoryIndex and MessageRow with an optional API base for attachment and tool-detail requests. Poll every two seconds only on visible desktop pages. Preserve the main conversation and its scroll position.

**Workspace:** Continue in the existing working directory because the Codex engine and earlier requested changes are uncommitted here. Preserve those changes. Existing-file baselines for review are in `/tmp/cw-subagents-before`; do not stage or commit unrelated work.

## Constraints and review focus

- Use the existing desktop breakpoint, 860px; make no subagent requests on mobile.
- Resolve every child through its parent. Reject traversal, foreign children, and symlink escapes.
- Read-only Codex methods: no resume, start, fork, send, or unsubscribe for viewing.
- Preserve Claude's ordinary main-thread filtering; allow sidechain rows only in a child transcript index.
- Recover child lists after reload; distinguish running, waiting, completed, stopped, failed, and unknown states without inventing activity.
- Handle resumed agents, stale task events, partial transcript lines, replaced Codex processes, and switching the selected parent or child while a request is in flight.
- Keep reads incremental and caches bounded; show meaningful errors and allow retry.

## Task 1: Claude data and parent-scoped read routes

Files: `server/src/subagents.ts`, `server/src/claude-subagents.ts`, corresponding tests; small changes to `runner.ts`, `transcripts.ts`, `index.ts`.

- [x] Write failing tests for sidechain history, task lifecycle, persisted child discovery, parent isolation, traversal, missing files, incremental updates, and read-only routes.
- [x] Add shared `SubagentInfo` and read-only provider interfaces; track real SDK task lifecycle in runner snapshots.
- [x] Incrementally read parent task metadata and discover child files; reuse SessionIndex with explicit sidechain support for child history.
- [x] Register list, messages, tool-result, entry, and image GET routes under `/api/sessions/:id/subagents`.
- [x] Run the relevant tests and server typecheck.

## Task 2: Codex child discovery and history

Files: `server/src/codex/subagents.ts`, tests; integration in `index.ts`.

- [x] Write failing tests for paginated discovery, nested descendants, parent isolation, live lifecycle events, restart/replacement, live history, and absence of mutation methods.
- [x] Discover actual spawned child threads, combine native status/events, and use CodexHistory to read selected child messages.
- [x] Refresh history from notifications, recover from missed events by rereading when needed, and discard process-bound caches on process replacement.
- [x] Run the relevant tests and server typecheck.

## Task 3: Desktop panel and verification

Files: `web/src/components/SubagentsPanel.tsx`, `web/src/lib/types.ts`, `ChatView.tsx`, `MessageRow.tsx`, `ToolCard.tsx`, `GeneratedImage.tsx`, `styles.css`.

- [x] Add a compact right rail with active agents first; selection expands a read-only conversation pane with earlier-history loading.
- [x] Keep all child attachment and detail requests under the parent-scoped API base.
- [x] Stop polling on mobile/hidden pages, handle stale responses, and preserve both main-chat and child scroll positions.
- [x] Check desktop discovery, live updates, selection changes, completed/failed agents, detail/image links, mobile absence, and absence of message controls in a browser fixture.
- [x] Run all server tests, both typechecks, and the frontend build; get a focused read-only reviewer pass and fix material findings.
- [x] Request the normal graceful server restart as the last action.

## Execution notes

No work is deferred from the accepted scope. No new dependencies or paid model runs are needed for verification.

### Verification and review

- Focused read-only reviewer found four material issues: hidden-tab history gaps, actual SDK background snapshot fields, task-updated status patches, and Codex waiting flags. All four were reproduced with failing tests and fixed; no deferred review findings.
- Selected Codex history uses read-only snapshots instead of assuming child notifications are delivered. Snapshots are cached briefly to share message/detail/image reads; polling never resumes or starts a child.
- Browser fixtures passed for Claude and Codex: desktop selection, live updates, more than 80 queued rows, earlier history, late child responses, task status, images/details, main/child scroll retention, GET-only access, and zero mobile polling.
- Existing Claude child transcripts were read successfully without changing them.

Final checks: 337/337 server tests, server typecheck, frontend typecheck/build, and focused browser scenarios passed. Normal graceful restart requested for deployment.
