# Inline goal input implementation plan

> **For agentic workers:** Use superpowers:executing-plans to implement this change in this session.

**Goal:** Implement approved mockup B: enter and edit goals in the message composer, with a readable goal strip and direct edit/pause/delete controls.

**Architecture:** Keep the existing goal API and native goal activation. The goal hook owns a separate editing snapshot; Composer displays that snapshot while retaining the ordinary message and attachments. NewChat submits the goal and first message together.

**Tech Stack:** React, TypeScript, existing CSS, Node tests and opt-in Playwright browser tests.

**Spec:** User-approved variant B in this conversation (creation, work, edit).

## Global Constraints

- No goal popover. Sending creates and immediately activates the goal.
- Editing preserves the existing status; cancel restores the message draft.
- The goal strip has a status/actions row and a separate wrapped objective row.
- User correction: no token-budget UI; goals have no token limit. Saving or resuming a previously limited goal clears its budget.
- Test without production chats; frontend-only deployment uses `cd web && npm run build`.
- Preserve pre-existing changes in styles.css and server files. Work in this checkout; no unrelated commits.

## Review Focus

- Failed submission retains the editable objective.
- Switching chats/engines does not expose another chat's goal draft.
- Background accounting updates do not overwrite typed edits.
- Goal text beginning with `/` is never interpreted as a chat command.
- Goal submission never sends hidden message attachments or enters the message queue.

### Task 1: Inline composer and goal actions

**Files:** Modify `web/src/components/GoalControl.tsx`, `Composer.tsx`, `ChatView.tsx`, `NewChat.tsx`, `web/src/styles.css`; create `server/src/web-goal-composer.test.ts`.

**Interfaces:** The goal hook exposes a controlled draft, edit/cancel/submit actions. Composer accepts the goal controller and an optional new-chat goal callback. Existing chats submit through the goal API; new chats send the objective as their initial message with the goal payload.

- [x] Add browser regressions for inline create/edit/cancel, failed saves, pause preservation, delete and new-chat submission.
- [x] Run the browser test against the old code and confirm inline input assertion fails.
- [x] Implement the hook, composer integration and approved two-row goal strip.
- [x] Run browser regressions at mobile/desktop sizes, goal unit tests, full server suite and frontend typecheck.
- [x] Review the diff and build the frontend to publish the approved interface.


## Verification

- Browser regressions passed for mobile, desktop, new-chat creation, pending voice transcription, attachments, errors, repeated edit, and unlimited saved/resumed goals.
- Mobile history regressions and goal unit tests passed.
- Full server suite: 469 passed, 5 opt-in tests skipped, 0 failed.
- Frontend and server typechecks passed; production frontend build completed.
- Independent review found repeated-edit draft reset and pending-transcription submission; both reproduced with failing tests and corrected.
