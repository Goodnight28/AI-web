# Compact sidebar limits implementation plan

> **For agentic workers:** Execute this small frontend change inline; user requested implementation of the approved mockup.

**Goal:** Match approved mockup 10: one compact strip per provider, provider icons, percentages on the right, dates beneath every 5 px bar.

**Architecture:** Keep existing limit feeds and `Meter`, place each provider's meters in a flexible grid beside its logo. Scope compact typography and separators to the sidebar limits; system meters keep their existing styles.

**Tech stack:** React, TypeScript, CSS, Vite.

**Spec:** User-approved `/tmp/claude-web-limits-mockups/j.html` and `/tmp/claude-web-limits-mockups/j.png`.

## Constraints

- Claude uses the orange Claude mark; Codex uses the OpenAI mark.
- One available window stretches across the provider's available width; two share it equally.
- Time alone for today's reset, otherwise date and time; omit «сброс» and «в».
- Bars retain the existing 5 px meter thickness and severity colors.
- A separator divides providers; absent data produces no empty provider row.
- Preserve other ongoing changes in this working directory. No commit or backend restart is needed.

## Implementation and verification

- [x] Add provider marks to `web/src/components/icons.tsx` using the SVG assets used in the approved mockup.
- [x] Update `web/src/components/RateLimits.tsx` to render provider strips and plain reset dates.
- [x] Update `web/src/styles.css` with compact scoped layout and remove the unused textual provider heading rule.
- [x] Check the real component in Chromium at narrow sidebar widths, with one/two windows, one/both providers, absent dates, light/dark themes, and no limits.
- [x] Confirm dates and percentages fit and all sidebar bar heights equal 5 px. Check no regression to shared system meter styling.
- [x] Run the frontend build and inspect the final diff.

## Review focus

One provider only; Codex with two windows; a missing reset time; long reset dates at a 320 px phone viewport; provider names available to assistive technologies despite icon-only presentation.

## Execution notes

Small reversible presentation change: verify the rendered layout and build; do not add tests that merely restate the CSS or markup. Work in place because the existing uncommitted implementation is the baseline this UI depends on.

Verified 28 isolated Chromium layouts using the actual React components: seven data scenarios × 320/390 px viewport widths × light/dark themes. Checked provider names for accessibility, percentage alignment, reset placement and overflow, equal/full-width windows, and matching 5 px limit/system bars. Both logo paths match the approved assets. `npm run build` and `git diff --check` passed. Frontend build deployed through the normal static asset build; no backend restart.
