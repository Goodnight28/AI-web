# Composer A — approved design

User approved v3 mockups on 2026-10-25, with the final correction: no explanation below “Сжать контекст”.

- One subdued outer focus border, no inner textarea outline; equal toolbar spacing and aligned controls.
- Desktop keeps one toolbar. Mobile has model/access/context on the first row, attachment/goal/voice/send on the second. Existing recording, attachments, queue/long press remain usable.
- Context is always available, including new chats. Unknown use is “Ещё нет данных”, never a fabricated percentage. Codex 1M setting remains available and applies to new chats.
- Expired Claude cache: small snowflake centered inside the usage ring; explanation in the popover. Codex has no cache timer.
- Both context popovers have “Сжать контекст”; no explanatory copy below. Busy/empty/compacting states disable duplicate submissions.
- Codex Goal is real persisted thread state, editable, pausable/resumable, visible as a compact desktop strip and a compact mobile toolbar button. Native notifications update status and accounting; reload restores state. Draft goal can be selected before the first message. Do not implement a competing continuation loop.
- Goal editor shows objective and actual token/time accounting; an optional token budget is explicitly user-selected, never inferred. Paused/completed/blocked/limited states must remain distinguishable.
- Enlarge the inner Stop square. Keep the current thick effort slider, remove reset icon, always render both endpoint labels, including unfamiliar Codex effort levels.

Approaches: A (one unified panel) selected over B (separate settings band). Mobile goal detail is a popover, not a persistent tall banner. Mockup source: `.superpowers/brainstorm/978089-1792956036/content/composer-proposal-v3.html` in the original checkout.

No unrelated changes, new dependencies, live-user test chats or credentials. Server restart only via `claude-web restart`, last step after verification.
