# Shared Claude environment implementation plan

> Execute inline using superpowers:executing-plans and test-driven-development.

Goal: use Claude's instructions, project memory, and enabled plugin skills as shared sources in Codex chats.

Architecture: preserve user-owned files; migrate generated global instructions to a symlink. Feed the selected project's memory index through thread configuration, with paths to its original notes. Link enabled user plugin skills and suppress duplicate Codex plugin skills through thread skill configuration.

Scope approved in conversation: items 1, 2, 4. Item 5 (hooks and agents) is excluded. Item 3 (parent-directory inheritance) awaits an answer and is not part of this implementation yet.

## Constraints

- Preserve existing uncommitted changes; develop against their snapshot in an isolated worktree.
- Never copy credentials, change site access, or modify Claude hooks/agent configuration.
- Global and project instructions remain in their original files. Do not overwrite independent Codex files or links.
- Transfer only enabled user-scoped Claude plugins; no installs or dependencies.
- Memory is selected per new chat. Read current original index/notes before working; the CLI retains the initial developer-message on resume/fork.
- Peekaboo diagnosis is read-only; the Mac currently fails its SSH connection timeout.

## Tasks

1. Instructions and memory: add regression tests for generated-file migration, live updates, foreign links, missing sources, exact-project memory selection, and bounded memory indexes. Implement links and thread memory config.
2. Plugin skills: test enable/disable/update, removal of owned links, preservation of foreign files, and duplicate suppression. Implement source discovery and links; keep hooks and MCP plugin configuration outside scope.
3. Integration: pass Claude/Codex paths to thread config, update the documentation, run focused tests, typecheck, and the server suite. Have a read-only reviewer check the resulting change.
4. Apply only task changes back to the original checkout after checking original file hashes, verify there, and request the documented graceful restart as the final deployment step.

## Verification

Run focused tests with node --test src/codex/env-sync.test.ts src/codex/host.test.ts; run npm run typecheck and npm test from server. Tests use temporary Claude/Codex homes and a fake app-server, without real user credentials or model calls.

## Review focus

Owned symlinks must never delete their targets; disabled or removed plugins must stop contributing skills; copied instructions with user edits must not be silently discarded; project memory must not leak into unrelated chats; native plugin suppression applies only when its shared Claude replacement was successfully linked.

## Progress

- Initial investigation: instructions are copied, user skills are symlinked, plugin skills and project memory are omitted.
- Peekaboo: user confirmed it is intentionally disabled on the Mac. No changes needed.
- Ruling: parent inheritance remains unchanged pending the user's answer; hooks and agents stay excluded.
- Review fixes: preserve independently configured developer instructions/skill toggles; back up differing generated instructions, including when the source is missing; filter duplicate slash commands too.
- Actual pinned CLI verified from a temporary home, without credentials: 16 shared skills discovered, native duplicate disabled, independent skill setting and instructions retained, memory index attached, zero skill parse errors.
- CLI limitation verified by reviewer with a local fake model provider: resume/fork retain the initial developer-message even with explicit instruction overrides. Documentation promises memory on creation and reading current originals, not retroactive injection.

- Complete: task changes applied to original checkout; concurrent README additions and shutdown fix preserved.
- Final validation in original checkout: npm run typecheck passed; npm test passed, 412 tests, 0 failures.
- Live shared environment: global instructions are a symlink to ~/.claude/CLAUDE.md; 16 shared skills linked; duplicate native skill paths disabled through per-thread settings.
- Deployment: documented graceful restart requested after validation; new memory context applies to newly created chats.
