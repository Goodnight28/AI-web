# File selection and drag-and-drop implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Select multiple files, move or trash them together, and drag files with mouse or touch.

**Architecture:** Extend file routes with per-path batch results, reuse FolderPicker in a move dialog, and keep desktop and touch drag lifecycles in a focused hook with shared DOM drop targets.

**Tech Stack:** Fastify, Node 24, React, TypeScript, existing CSS; no new dependencies.

**Spec:** `docs/superpowers/specs/2026-10-25-file-selection-design.md`

## Global constraints

- Preserve unrelated dirty changes; work in the current feature branch so the existing application changes remain available.
- All mutation tests use temporary files and a temporary XDG_DATA_HOME.
- Touch controls remain outside the scroll container; ordinary swipe must still scroll.
- Never overwrite conflicting destinations or delete permanently without confirmation.
- Restart only through `claude-web restart`, as the last step after server checks and frontend build.

## Review focus

- Destination alias through symlink must not allow moving a folder into itself.
- Partial failure must keep failed items available and selected.
- A touch swipe before hold must not move files or become a click.
- Cancelled/unmounted touch drag must release timers, highlights and event listeners.
- External uploads must remain separate from internal drags.

### Task 1: Batch file operations

**Files:** modify `server/src/files.ts`; create `server/src/files.test.ts`.

**Interfaces:** POST `/api/files/batch`, body `{ action: 'move' | 'trash' | 'delete', paths: string[], destination?: string }`, returns `{ results: { path: string; ok: boolean; error?: string; code?: string }[] }`. A move never replaces an existing entry, including dangling symlinks; trash/delete reuse current protections.

- [x] Write route integration tests with real temporary files: moving file+folder, duplicate names, same folder, self/descendant including symlink alias, invalid payload, partial success, trash and explicit permanent delete.
- [x] Run `node --test src/files.test.ts`; expect failure because batch route is absent.
- [x] Implement validated per-item operations and no-clobber move.
- [x] Re-run targeted tests and server typecheck; expect success.

### Task 2: Selection and move UI

**Files:** modify `web/src/components/FilesView.tsx`, `web/src/lib/files.ts`, `web/src/styles.css`; create `web/src/components/FileMoveDialog.tsx`.

**Interfaces:** FileMoveDialog takes paths, starting folder, onClose and onMoved(successful paths); the file helpers consume Task 1 batch results and report partial outcomes.

- [x] Verify missing selection behavior through isolated browser before implementation.
- [x] Add selection mode, select-all, accessible row checkboxes, fixed action toolbar, grouped trash confirmation and permanent-delete fallback.
- [x] Reuse FolderPicker in a move dialog, add per-row move menu, keep failed paths selected, clear selection on folder change.
- [x] Browser check select-all, cancel, grouped trash, successful/partial move at desktop and phone width.

### Task 3: Desktop and touch drag

**Files:** create `web/src/lib/fileDrag.ts`; modify `FilesView.tsx` and `styles.css`.

**Interfaces:** hook takes current directory, selected paths, disabled flag, list ref and onDrop(paths, destination); exposes row desktop/touch handlers and drag display state. Drop targets carry `data-file-drop` with an absolute folder path.

- [x] Verify missing internal drag with browser against the old UI.
- [x] Implement mouse data transfer and touch hold, hit testing, cancel, ghost, highlighted folders/breadcrumbs, autoscroll and click suppression.
- [x] Exercise desktop drag, touch hold+drop, early swipe, cancelled touch, selected-group drag and external upload in isolated browser.
- [x] Run server suite, server typecheck and web build. Request a read-only reviewer for this feature, address material findings, then deploy with graceful restart.


## Verification

- Baseline: 376 server tests passed before implementation.
- Ten new route tests were observed failing and then passing; final suite: 386 passed, 0 failures.
- Server typecheck and production web build passed.
- Isolated real-server browser checks passed at desktop and phone widths: selection, partial move, grouped trash, mouse drag into folders and onto breadcrumbs, touch hold and group drag, touch cancellation, early swipe, edge autoscroll, and external upload.
- Delayed folder navigation disables move confirmation until its destination is ready.
- Read-only reviewer found an external-drop/busy-dialog conflict; the guard was added and a delayed-response browser check passed, including Escape protection.
- Native iPhone/WebKit gesture behavior needs a user device check; Chromium touch emulation cannot establish that result.
- Existing dirty work remains in place; no unrelated changes were committed or reverted. Deployment uses the prescribed graceful restart.
