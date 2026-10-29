# Site & Tailscale Access Toggles Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A button in the Claude Web sidebar opens a list of toggles: registered sites (first: Crowdlending on :8443) and Tailscale. They switch access on and off, and switch themselves off automatically.

**Architecture:** A root-owned bash helper `claude-web-access` is the only thing that touches ufw, the per-site flag files and the `tailscaled` service. Claude Web calls it via a narrow passwordless sudo rule. Sites are always present in Caddy and gated per request by a flag file (`file` matcher), so toggling never reloads Caddy. A root systemd timer runs `claude-web-access expire` every minute and at boot. The Claude Web server reads registry, flag files and `/sys/class/net/tailscale0` without privileges and pushes state to tabs over the existing websocket.

**Tech Stack:** bash (root helper, deploy scripts), Node 24 + Fastify + TypeScript run directly (server), `node:test`, React + Vite (web), Caddy 2.11.7, ufw, systemd, Tailscale 1.104.

**Spec:** `docs/superpowers/specs/2026-10-18-site-access-toggles-design.md`

## Global Constraints

- First action: `git checkout -b site-access-toggles` in `/home/dev/Projects/My/claude-web`; all work stays on that branch. The uncommitted `extra-ports` / `GUARDED_PORTS` edits in `deploy/` get replaced by Task 3, not kept.
- No sudo for the implementer: root parts are tested with a fake root (`CW_ACCESS_TEST_ROOT`) and stub commands on `PATH`. The user runs the real root scripts at the end.
- Auto-off: sites after **3 h** (10800 s), Tailscale after **10 h** (36000 s).
- Toggling a site never runs `systemctl reload/restart caddy`. Reload happens only in `claude-web-access render`, i.e. on registration.
- Claude Web itself (443) never appears in the list. Site ports 22, 80, 443, 8787, anything below 1024 and the port sshd listens on (`sshd -T` → `port`) are rejected. Site ids must match `^[a-z0-9][a-z0-9-]{0,31}$`, and `tailscale` is reserved.
- Site upstream must match `^127\.0\.0\.1:[0-9]{2,5}$`.
- ufw rule comment for site rules: `cw-access:<id>` (must not contain `claude-web`: the 443 cleanup loop in `setup-root.sh` filters on that).
- Flag/state dir: `/run/claude-web/access/` (0755), flag `<id>.on` (0644) with lines `since=<epoch s>` and `until=<epoch s>`.
- Registry: `/etc/claude-web/sites/<id>.conf` with `NAME=`, `PORT=`, `UPSTREAM=`. Hosts: `/etc/claude-web/hosts` with `PUBLIC_IP=`, `TAILSCALE_HOST=` (optional).
- Server restart only via `claude-web restart`, as the very last step (CLAUDE.md). Frontend: `cd web && npm run build`, no restart needed.
- iPhone rules from CLAUDE.md: no buttons over `overflow: auto` areas; inputs ≥16px on touch.
- UI copy is Russian.

## Review Focus

- The helper is called with junk (`on ../x`, `on tailscale2`, `on` with an empty id, extra args): it must refuse and change nothing. Covered by a test in Task 1.
- `off` when ufw holds rules for an IP that has since left the allowlist: all `cw-access:<id>` rules must go. Covered by a test in Task 1.
- A boot with stale ufw rules and an empty `/run` must end with no rules and Tailscale stopped. Covered by `expire` tests in Tasks 1 and 2.
- Two toggles racing (UI click vs timer) must not interleave: the helper holds `flock` on `/run/claude-web/access/.lock`. Covered by a test in Task 1.
- The helper fails (sudo missing, non-zero exit): the UI shows the error text in the row and the switch shows the real state. Covered by a test in Task 4 and a check in Task 5.

---

### Task 1: Root helper — sites

**Files:**
- Create: `deploy/claude-web-access`
- Create: `deploy/tests/access.test.sh`, `deploy/tests/stubs/{ufw,systemctl,caddy,runuser,sshd}`

**Interfaces:**
- Produces (CLI, all exit 0 on success, non-zero + Russian message on stderr on failure):
  - `claude-web-access on <id>` / `off <id>`: sites in this task, `tailscale` in Task 2.
  - `claude-web-access expire`: switch off expired or inconsistent entries.
  - `claude-web-access sync`: re-apply ufw rules of enabled sites from the current allowlist.
  - `claude-web-access render [--no-reload]`: write `/etc/caddy/sites.d/site-<id>.caddy` for every registered site and delete stale `site-*.caddy`. Without the flag it validates `/etc/caddy/Caddyfile` as user `caddy` and reloads Caddy; if validation fails it restores the previous files and exits 1.
  - `claude-web-access status`: one human-readable line per entry.
- Test hooks, honoured **only when `EUID != 0`**: `CW_ACCESS_TEST_ROOT` (path prefix for every `/etc`, `/run` path, required when not root) and `CW_ACCESS_NOW` (epoch seconds).

Behaviour the tests pin down:
- **on site:** `ufw allow from <ip> to any port <PORT> proto tcp comment cw-access:<id>` for each allowlist entry. If `TAILSCALE_HOST` is set, also `ufw allow in on tailscale0 to any port <PORT> proto tcp comment cw-access:<id>`. Then write the flag (`until = now + 10800`). Calling `on` again restarts the 3 h.
- **off site:** remove the flag first, then delete every rule whose line ends in `# cw-access:<id>`: re-read `ufw status numbered` after each `ufw --force delete N`. Verify that no such rule and no flag remain, else exit 1.
- **expire:** a site whose flag has `until <= now` gets switched off. A registered site without a flag gets its leftover rules removed.
- **Caddy site file:** for the public IP: `import server_tls` + allowlist snippet. For `TAILSCALE_HOST` (if set): `@denied not remote_ip 100.64.0.0/10 fd7a:115c:a1e0::/48`. Both addresses first `abort` unless `file { root <R>/run/claude-web/access; try_files <id>.on }` matches, then `reverse_proxy <UPSTREAM>` and log to `/var/log/caddy/site-<id>.log`.
- Every mutating command holds `flock` on `<R>/run/claude-web/access/.lock`.

- [ ] **Step 1: Write stubs and the failing tests**

Stubs log every call to `$T/calls.log`. `ufw` keeps rules in `$T/ufw.rules`: it supports `allow …`, `status`, `status numbered` (printing `[ N] <port>/tcp[ on <if>]  ALLOW IN  <src>  # <comment>`) and `--force delete N`. `systemctl` keeps unit states in `$T/units` (`start|stop|is-active|cat|reload|enable|disable`). `caddy validate` exits per `$T/caddy.validate` (default 0). `runuser -u caddy -- …` execs the rest.

Test functions in `access.test.sh` (each sets up a fresh `$T` with registry `crowdlending.conf` = `NAME=Crowdlending`/`PORT=8443`/`UPSTREAM=127.0.0.1:5173`, hosts `PUBLIC_IP=203.0.113.10`/`TAILSCALE_HOST=claude-vps.tail88491b.ts.net`, allowlist `198.51.100.10 198.51.100.20`):
```
test_on_adds_rules_and_flag      # 3 rules (2 IPs + tailscale0) with comment cw-access:crowdlending; flag until == NOW+10800
test_on_without_tailscale_host   # hosts without TAILSCALE_HOST → only the 2 IP rules
test_off_removes_all_rules       # pre-seed an extra rule for 1.2.3.4 # cw-access:crowdlending → after off: 0 rules with that comment, flag gone, other rules untouched
test_off_reports_leftover        # ufw stub refuses delete ($T/ufw.nodelete) → exit 1, stderr mentions "не удалось"
test_rejects_bad_ids             # on ../x | on tailscale2 | on '' | on Crowd | on a b → exit≠0, calls.log has no ufw allow, no flag
test_rejects_bad_registry        # PORT=443, PORT=80, PORT=8787, PORT=999, UPSTREAM=10.0.0.1:80 → on exits≠0, nothing changed
test_rejects_ssh_port            # sshd stub prints 'port 2222', PORT=2222 → on exits≠0
test_expire_turns_off_expired    # flag until=NOW-1 → after expire: no flag, no rules
test_expire_keeps_valid          # flag until=NOW+60 → unchanged
test_expire_cleans_flagless      # rules present, no flag → removed
test_sync_follows_allowlist      # on, then allowlist = 198.51.100.10 only, sync → rules for 198.51.100.20 gone, tailscale0 rule kept
test_render_writes_site_file     # file site-crowdlending.caddy contains "import server_tls", "try_files crowdlending.on", "reverse_proxy 127.0.0.1:5173", "claude-vps.tail88491b.ts.net:8443"; stale site-old.caddy deleted; systemctl reload caddy called
test_render_restores_on_invalid  # $T/caddy.validate=1 → exit 1, previous site file content restored, no reload
test_lock_serialises             # hold flock on the lock in background for 2 s; `on` blocks until released (elapsed ≥ 2 s)
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bash deploy/tests/access.test.sh`
Expected: FAIL, `deploy/claude-web-access: No such file or directory`.

- [ ] **Step 3: Implement `deploy/claude-web-access` (sites + render + status)**

Parse `KEY=value` with a read loop, never `source`. When running as root, refuse registry and hosts files that are not owned by root or that are group/world-writable. Path prefix: `R=""` as root, else `R="${CW_ACCESS_TEST_ROOT:?}"`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `bash deploy/tests/access.test.sh`
Expected: every `test_*` prints `ok`, exit 0.

- [ ] **Step 5: Commit**

```bash
git add docs/superpowers deploy/claude-web-access deploy/tests
git commit -m "Add claude-web-access root helper for site toggles"
```

### Task 2: Root helper — Tailscale

**Files:**
- Modify: `deploy/claude-web-access`
- Modify: `deploy/tests/access.test.sh`

**Interfaces:**
- Consumes: Task 1 CLI, lock, flag format.
- Produces: `on tailscale` / `off tailscale`; `expire` also covers Tailscale.

Tailscale is switched with `systemctl start|stop tailscaled`. The unit's `ExecStopPost=tailscaled --cleanup` removes `tailscale0` and the netfilter rules. Prefs are never edited: no `tailscale up/down/set` (anti-goal).

- [ ] **Step 1: Write the failing tests**
```
test_ts_on_starts_and_flags      # systemctl start tailscaled called; flag tailscale.on until == NOW+36000
test_ts_off_stops_and_unflags    # flag removed first, then systemctl stop tailscaled; is-active false
test_ts_off_reports_still_active # stub keeps unit active ($T/ts.sticky) → exit 1
test_ts_absent                   # systemctl cat tailscaled fails → on tailscale exits≠0 "Tailscale не установлен", status has no Tailscale line
test_expire_ts_expired           # flag until=NOW-1, unit active → stopped, flag gone
test_expire_ts_unflagged_active  # no flag, unit active (boot / manual start) → stopped
test_ts_never_calls_tailscale_cli # calls.log contains no "tailscale up|down|set"
```

- [ ] **Step 2: Run to verify they fail**

Run: `bash deploy/tests/access.test.sh`
Expected: the new `test_ts_*` / `test_expire_ts_*` FAIL, the Task 1 tests still pass.

- [ ] **Step 3: Implement Tailscale in the helper**

- [ ] **Step 4: Run to verify all pass**

Run: `bash deploy/tests/access.test.sh`
Expected: all `ok`, exit 0.

- [ ] **Step 5: Commit**

```bash
git add deploy/claude-web-access deploy/tests/access.test.sh
git commit -m "claude-web-access: Tailscale toggle via tailscaled service"
```

### Task 3: Deploy integration (setup, allowlist, sudoers, timer, docs)

**Files:**
- Modify: `deploy/setup-root.sh`, `deploy/claude-web-allow-ip`
- Create: `deploy/claude-web-access.sudoers`, `deploy/claude-web-access.service`, `deploy/claude-web-access.timer`
- Create: `deploy/tests/deploy.test.sh`
- Modify: `README.md`, `CLAUDE.md`

**Interfaces:**
- Consumes: Task 1/2 CLI.
- Produces: an installed `/usr/local/sbin/claude-web-access`, sudoers rule, enabled timer, `/etc/claude-web/{hosts,sites/}`, `/etc/caddy/sites.d/` import.

Changes:
- `setup-root.sh`:
  - revert the `GUARDED_PORTS` / `extra-ports` edits, so the ufw block handles 443 only, as in the last commit;
  - keep the `(server_tls)` snippet and `import /etc/caddy/sites.d/*.caddy`;
  - add: `install -d -m 755 /etc/claude-web/sites`; write `/etc/claude-web/hosts` (`PUBLIC_IP=$SERVER_IP`; `TAILSCALE_HOST` from `tailscale status --json` `.Self.DNSName` without the trailing dot if `tailscaled` is active, else keep the previous value);
  - install the helper (0755 root), sudoers via `visudo -cf` then `install -m 440`, and the units; `systemctl daemon-reload && systemctl enable --now claude-web-access.timer`;
  - if the `tailscaled` unit exists: make sure `/etc/default/tailscaled` has `TS_PERMIT_CERT_UID=caddy`, then `systemctl disable tailscaled`;
  - run `claude-web-access render --no-reload` before `start_caddy`, and `claude-web-access expire` at the end. Expire stops Tailscale when there is no flag (spec: off right after install).
- `claude-web-access.sudoers`: `dev ALL=(root) NOPASSWD: /usr/local/sbin/claude-web-access on *, /usr/local/sbin/claude-web-access off *` (user substituted from `APP_USER`).
- `.timer`: `OnBootSec=10s`, `OnUnitActiveSec=60s`, `AccuracySec=5s`, `WantedBy=timers.target`. `.service`: `Type=oneshot`, `After=ufw.service`, `ExecStart=/usr/local/sbin/claude-web-access expire`.
- `claude-web-allow-ip`: revert `extra-ports` (back to 443). After `add`/`remove` (after `reload`) run `/usr/local/sbin/claude-web-access sync` if it is executable.
- `README.md`: a «Доступ к сайтам и Tailscale» section (button, 3 h / 10 h, `sudo claude-web-access status`, how a project registers a site: drop `/etc/claude-web/sites/<id>.conf`, run `claude-web-access render`) and the Tailscale HTTPS step. `CLAUDE.md`: replace «У `dev` нет sudo» with: no sudo except `claude-web-access on|off`, and do not toggle access without the user asking.

- [ ] **Step 1: Write the failing tests** (`deploy/tests/deploy.test.sh`)
```
test_syntax                      # bash -n on setup-root.sh, claude-web-allow-ip, claude-web-access
test_setup_has_no_extra_ports    # grep -c 'extra-ports\|GUARDED_PORTS' deploy/ → 0
test_caddyfile_with_site_adapts  # extract write_caddyfile (awk from 'write_caddyfile() {' to 'start_caddy() {'), paths → $T; render site via helper with CW_ACCESS_TEST_ROOT=$T;
                                 # `caddy adapt` of the result: servers listen [:443] [:80] [:8443]; exactly one TLS policy has subject 203.0.113.10; the :8443 routes mention crowdlending.on
                                 # run for TLS_MODE acme and internal
test_allow_ip_calls_sync         # `need_root` blocks a real run, so check structure: the `add)` and `remove)` branches of claude-web-allow-ip each call `claude-web-access sync` after `reload`
test_units_and_sudoers_present   # files exist; sudoers line allows only "on *" and "off *"
```

- [ ] **Step 2: Run to verify they fail**

Run: `bash deploy/tests/deploy.test.sh`
Expected: FAIL on `test_setup_has_no_extra_ports`, `test_allow_ip_calls_sync`, `test_units_and_sudoers_present`.

- [ ] **Step 3: Implement the changes above**

- [ ] **Step 4: Run both suites**

Run: `bash deploy/tests/deploy.test.sh && bash deploy/tests/access.test.sh`
Expected: all `ok`.

- [ ] **Step 5: Commit**

```bash
git add deploy README.md CLAUDE.md
git commit -m "Deploy claude-web-access: sudoers, expiry timer, Tailscale cert permission"
```

### Task 4: Server — access state, API, push

**Files:**
- Create: `server/src/access.ts`, `server/src/access.test.ts`
- Modify: `server/src/config.ts` (Config + defaults), `server/src/index.ts` (routes, bootstrap, broadcast), `server/package.json` (script `"test": "node --test src/*.test.ts"`)

**Interfaces:**
- Produces:
```ts
export interface AccessToggle {
  id: string;                 // site id or 'tailscale'
  kind: 'site' | 'tailscale';
  name: string;               // registry NAME, or 'Tailscale'
  port?: number;
  url?: string;               // https://<PUBLIC_IP>:<PORT>
  tailscaleUrl?: string;      // https://<TAILSCALE_HOST>:<PORT>, only if TAILSCALE_HOST set
  on: boolean;
  since?: number;             // ms
  until?: number;             // ms
}
export type AccessPaths = Config['access'];
export type Runner = (cmd: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
export function listAccess(p: AccessPaths, nowMs?: number): AccessToggle[];
export async function setAccess(p: AccessPaths, id: string, on: boolean, run?: Runner): Promise<void>; // throws Error(helper stderr, last non-empty line; fallback 'Не удалось переключить доступ')
export const ACCESS_ID_RE: RegExp; // /^[a-z0-9][a-z0-9-]{0,31}$/
```
- `Config.access: { registryDir: string; hostsFile: string; stateDir: string; tailscaleNet: string; tailscaleBin: string; helper: string[] }`, defaults `/etc/claude-web/sites`, `/etc/claude-web/hosts`, `/run/claude-web/access`, `/sys/class/net/tailscale0`, `/usr/sbin/tailscaled`, `['sudo','-n','/usr/local/sbin/claude-web-access']`. `loadConfig` merges a partial `access` object over these defaults.
- HTTP: `GET /api/access` → `{ toggles: AccessToggle[] }`. `POST /api/access/:id` with `{ on: boolean }` → `{ toggles }`. Status 400 if `on` is not a boolean, 404 for an unknown id or one failing `ACCESS_ID_RE`, 500 `{ error }` on helper failure.
- WS: `{ type: 'access', toggles }`, sent when the list's JSON changes (checked in the existing `onSample` callback) and after every POST. Bootstrap gains `access: AccessToggle[]`.

Rules: a site is `on` when its flag exists and `until > now`. Tailscale is listed only if `tailscaleBin` exists; it is `on` when `tailscaleNet` exists, with `since/until` from its flag if present. Order: sites by `name`, Tailscale last. Malformed registry entries are skipped, not thrown.

- [ ] **Step 1: Write the failing tests** (`node:test`, temp dirs)
```
listAccess: site off without flag                      → on=false, url='https://203.0.113.10:8443', tailscaleUrl='https://claude-vps.tail88491b.ts.net:8443', port=8443
listAccess: site on with valid flag                    → on=true, since=since*1000, until=until*1000
listAccess: expired flag counts as off                 → on=false
listAccess: tailscale hidden when tailscaleBin missing → no entry with id 'tailscale'
listAccess: tailscale on follows tailscaleNet          → on=true even without flag; since undefined
listAccess: skips bad registry (PORT=abc, bad id file name 'Bad.conf') → not listed, no throw
listAccess: order                                      → ['alpha','crowdlending','tailscale'] for sites Alpha/Crowdlending
setAccess: runs helper with on/off and id              → fake Runner received [...helper,'on','crowdlending']
setAccess: helper failure surfaces stderr              → rejects with message 'не удалось удалить правила ufw' from stderr 'x\nне удалось удалить правила ufw\n'
setAccess: rejects bad id before running               → 'on ../x' never reaches Runner
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd server && npm test`
Expected: FAIL, `Cannot find module './access.ts'`.

- [ ] **Step 3: Implement `access.ts`, config defaults, routes, bootstrap field and the broadcast**

The default `Runner` is `execFile` with `timeout: 30_000`.

- [ ] **Step 4: Run tests and typecheck**

Run: `cd server && npm test && npm run typecheck`
Expected: all tests pass, tsc clean.

- [ ] **Step 5: Commit**

```bash
git add server
git commit -m "Server: access toggles API and live state"
```

### Task 5: Web — sidebar button and toggle list

**Files:**
- Create: `web/src/components/Switch.tsx` (moved from `SchedulesPage.tsx`, same props `{ on, onChange, label }`, plus `disabled?: boolean`)
- Create: `web/src/components/AccessMenu.tsx`
- Modify: `web/src/components/SchedulesPage.tsx` (import shared Switch), `web/src/components/Sidebar.tsx` (render `<AccessMenu />` inside `.brand` right after `<span>Claude Web</span>`), `web/src/lib/types.ts` (`AccessToggle` same as server, `Bootstrap.access`), `web/src/lib/store.ts` (`access: AccessToggle[]`, set from bootstrap and on WS `access`), `web/src/styles.css`

**Interfaces:**
- Consumes: Task 4 HTTP/WS shapes.
- Produces: `export function AccessMenu(): JSX.Element | null`.

UI (from the spec):
- No toggles → render nothing.
- Icon button (`IconShield`, `aria-label="Доступ к сайтам"`). When any toggle is on it gets class `on`, a filled accent style that is visible at a glance.
- Click opens `.menu.access-menu` below the button, anchored left (`left: 0; right: auto`), `width: min(300px, calc(100vw - 24px))`, not inside a scrolling area. It closes on outside `mousedown`/`touchstart` and on Escape (same pattern as `ChatHeader.tsx`).
- Row: name (an `<a target="_blank" rel="noreferrer">` to `url` for sites), then `:<port>` muted, then `<Switch>`. While on, a second line: `включён ${duration(sec)} · выключится в ${fmtTime(until)}`. For a site with `tailscaleUrl`, add a small secondary link «через Tailscale».
- Toggle: the switch is disabled while the request is in flight. On success the list comes from the response. On failure the row shows `err.message` in `var(--danger)` and the switch keeps showing the server state.
- While open, re-render every 30 s so the durations stay current.

- [ ] **Step 1: Move `Switch` into `components/Switch.tsx`, import it in `SchedulesPage.tsx`**

Run: `cd web && npm run typecheck`
Expected: clean, SchedulesPage unchanged in behaviour.

- [ ] **Step 2: Implement store/types, AccessMenu, Sidebar slot, styles**

- [ ] **Step 3: Build**

Run: `cd web && npm run build`
Expected: tsc clean, vite build succeeds.

- [ ] **Step 4: Verify on a test instance (CLAUDE.md «Тестирование, не трогая прод»)**

Temp config adds `"access": {"registryDir": "<tmp>/sites", "hostsFile": "<tmp>/hosts", "stateDir": "<tmp>/access", "tailscaleNet": "<tmp>/tailscale0", "tailscaleBin": "<tmp>/tailscaled", "helper": ["<tmp>/fake-helper"]}`. `fake-helper` writes or removes `<tmp>/access/<id>.on` with since/until; for `tailscale` it also creates or removes `<tmp>/tailscale0`. Called with `fail` as the id, it prints `не удалось удалить правила ufw` to stderr and exits 1. Registry: `crowdlending.conf`, plus a `fail.conf` site; `<tmp>/tailscaled` is an empty file.

With headless chrome, screenshots at 1440×900 and 390×844:
- menu closed, all off: the icon is plain;
- menu open: Crowdlending row with switch off;
- after turning Crowdlending on: the row shows «включён 0 мин · выключится в HH:MM» and the icon is highlighted;
- turning `fail` on: the error text shows in the row, the switch is off.

Expected: all four states look right on both viewports, the menu fits inside the 390 px drawer. Stop the test server by pid, remove temp dirs.

- [ ] **Step 5: Commit**

```bash
git add web
git commit -m "Sidebar: access toggles menu"
```

### Task 6: Crowdlending registration script (outside the repo)

**Files:**
- Modify: `/home/dev/Projects/My/Crowdlending/test-server/setup-root.sh`
- Create: `/home/dev/Projects/My/Crowdlending/test-server/setup-root.test.sh`

**Interfaces:**
- Consumes: `deploy/setup-root.sh` from claude-web (re-run with the current IPs, as today) and the `claude-web-access render|expire` CLI.

New flow:
1. Re-run Claude Web's setup with `YES=1 APP_USER TLS_MODE` (keep the existing detection).
2. `usermod -aG docker`.
3. Write `/etc/claude-web/sites/crowdlending.conf` (`NAME=Crowdlending`, `PORT=8443`, `UPSTREAM=127.0.0.1:5173`, 0644 root).
4. `claude-web-access render`, then `claude-web-access expire`.
5. `DOCKER-USER` block (unchanged).

Remove: the `extra-ports` handling, the hand-written `/etc/caddy/sites.d/crowdlending.caddy` (delete it if present), and the old `SITE_FILE` heredoc. The plan text and final message say: the site starts off; turn it on with the button in Claude Web; Tailscale is off until turned on there; one-time step: enable HTTPS certificates in the Tailscale admin.

- [ ] **Step 1: Write the failing test**
```
test_syntax                         # bash -n
test_no_extra_ports_or_site_file    # grep 'extra-ports\|SITE_FILE\|sites.d/crowdlending' → none
test_registry_block                 # the heredoc for crowdlending.conf yields exactly NAME=Crowdlending, PORT=8443, UPSTREAM=127.0.0.1:5173
test_after_rules_idempotent         # the DOCKER-USER edit run twice on a temp after.rules → one block
```

- [ ] **Step 2: Run to verify it fails**

Run: `bash /home/dev/Projects/My/Crowdlending/test-server/setup-root.test.sh`
Expected: FAIL on `test_no_extra_ports_or_site_file` and `test_registry_block`.

- [ ] **Step 3: Rewrite the script per the flow above**

- [ ] **Step 4: Run to verify it passes**

Run: same command. Expected: all `ok`.

(No commit: the workspace root is not a git repo.)

### Task 7: Ship and hand over

- [ ] **Step 1: Final checks**

Run: `bash deploy/tests/access.test.sh && bash deploy/tests/deploy.test.sh && (cd server && npm test && npm run typecheck) && (cd web && npm run build)`
Expected: all green.

- [ ] **Step 2: Restart Claude Web as the last action of the turn**

Run: `claude-web restart`. Before the user runs the root scripts the button stays hidden, because there is no registry yet.

- [ ] **Step 3: Hand the user the run sheet**

1. Tailscale admin → DNS → enable HTTPS Certificates.
2. `sudo bash ~/Projects/My/Crowdlending/test-server/setup-root.sh` (from SSH: Caddy restarts once).
3. In Claude Web:
   - turn Crowdlending on → `https://203.0.113.10:8443` answers once the stack runs, turn it off → no answer;
   - turn Tailscale on → the Mac sees `claude-vps`; with both on → `https://claude-vps.tail88491b.ts.net:8443` opens;
   - turn Tailscale off → `claude-vps` disappears from the Mac.
