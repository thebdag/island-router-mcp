# Changelog

All notable changes to the Island Router MCP Server will be documented in this file.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versioned per [Semantic Versioning](https://semver.org/).

---

## [Unreleased]

### Changed
- Contributor and agent rules moved from `CODING-STANDARDS.md` (removed) into a short root `AGENTS.md`, folder `AGENTS.md` files (`src/core`, `src/cli`, `src/parsers`, `src/installer`, `test`), and on-demand references in `docs/standards/`. `CLAUDE.md` now imports `AGENTS.md` with `@AGENTS.md`; its old `@see` line loaded nothing. Agents follow a human-gated Learning Loop instead of appending to rule files.
- `npm run verify:invariants` checks more rules: no `configure terminal` anywhere in `src/`, pure parsers, one show allowlist, no SSH code in the MCP adapter, CLI or ADK agents, no `any` / `@ts-ignore`, no `console.log`, pinned dependency ranges, no tracked `node_modules/`, `coverage/` or `.DS_Store`, a committed `package-lock.json`, every `CLAUDE.md` being only `@AGENTS.md` beside an `AGENTS.md`, and every `ISLAND_*` / `ROUTER_*` setting in `src/` documented in README.
- New CI check: PR titles must follow Conventional Commits. Contributions no longer need a DCO sign-off line; they are accepted under the MIT License (inbound = outbound).
- Claude Code project settings (`.claude/settings.json`): a Stop hook runs typecheck, build, invariants and tests when code changed; edits to rule files ask a human first; agents may not read or edit `.env` files.

### Security
- Bumped `hono` to 4.13.27 and `@hono/node-server` to 2.1.13 to clear nine published advisories (GHSA-35wx-x9pq-979x, GHSA-4g8q-x826-x59j, GHSA-j3r2-rrfw-mq2r, GHSA-w7f3-43qv-6mx9, GHSA-wc4m-2pcm-27j4, GHSA-fchq-xxfc-3c5m, GHSA-9p9w-j23h-x3px, GHSA-v58w-qm4h-mqpq, GHSA-v7w6-2782-mvq5).

---

## [0.9.0] — 2026-12-15

### Security
- Writes no longer persist failed or partial changes. Every config command's reply is checked for Island CLI errors (`% …`, `Error:`, `Invalid …`, `Unknown/Ambiguous/Incomplete command`, `failed`); on an error the action stops before `write memory` and returns an error naming the command and the router's reply, instead of `applied: true`. A failed `write memory` is reported as not saved. `create_vlan` sends `end` after a failure so the session never stays in interface context; if the router rejects that `end`, the session is discarded instead of reused.
- A change is no longer reported as done when the router refused it in words the tool did not know. After `write memory` every action reads the change back: `applied` / `configured` / `removed` / `deleted` / `updated` / `cleared` is now `true` (saved without an error), `false` (a removal the router still lists, or no update to install) or `null` (not confirmed), with new fields `verified`, `warning` and `unexpected_replies`. **Callers that only test for `true` keep working; callers that assumed `true` must handle `null`.** Plain-word refusals (`Permission denied`, `No space left on device`, …) are now errors. A connection lost after saving is reported as saved but not verified, not as a failed change. `update` compares the version before and after, and tells you to check `show version` before retrying.
- During a write, the tool does not answer a line that looks like a question (such as `[Y/n]`): the command times out with "state is unknown" (`UNCONFIRMED` in `island-axi`) and the session is closed.
- `island-agent` sends router data to a model only with `--use-llm` (library: an explicit `model`). Before, an API key in the environment was enough. With the flag but no key it exits with code 2 before reading any router.
- `show log clear` (deletes the log), `show speedtest wait`, log and history tail modes, `show history end` without `begin`, and quotes inside a word are refused by the read allowlist.
- `ISLAND_READ_ONLY=true` (or `1`) refuses every configure action on MCP, `island-axi`, the ADK agents, and the setup wizard's syslog push before any SSH connection. The MCP startup banner and the `island_configure` description say so; `island-axi` returns `READ_ONLY`.
- Write audit log: one JSON line per write attempt (`timestamp`, `surface`, `device_id`, `action`, redacted `params`, `status` ok/unconfirmed/error/denied, `duration_ms`, `error`, `warning`), to stderr as `[island-audit] {...}` or appended to `ISLAND_AUDIT_LOG` (confined to the working or home directory; an existing file that others can read is tightened to `0600`, or the log falls back to stderr). Secret-looking keys, URL credentials, and secret query parameters (`passwd`, `client_secret`, `X-Amz-Signature`, %-encoded names, …) are redacted. The setup wizard's syslog push is audited too (`surface: "installer"`).

### Fixed
- Saved passwords of two routers can no longer overwrite each other when one id is the other's plus `:read`. Only a router whose id ends in `:read` is affected: run setup again to save its password under the new keychain entry (`router:<id>:admin`). All other entries keep their names.
- `set_syslog` with `udp` no longer warns that the change is not verified: the router leaves the protocol out when it is the default.
- `ntp` reads the source table that fw 4.1.1 prints (chrony's layout). Before, the values in `associations` were in the wrong fields, such as `^*` as the server's name. `offset` is in milliseconds and `poll` in seconds, as in the other layout; fields the router does not show are empty or `null`.
- `remove_dhcp` works. It sent only the MAC, which the router refuses with `Invalid IP address`; it now looks up the reservation and sends `no ip dhcp-reserve <ip> <mac>`. The result includes `ip`, and a MAC with no reservation is an error instead of `removed: true`. Found by the first real write on fw 4.1.1.
- A slow reply is no longer returned as empty output, or as the answer to the next command. The router's exact prompt is learned at login, and only that prompt ends a command, so output that contains `>`, `#` or `--More--` no longer cuts a reply short or hangs it.
- Output that never ends is capped at 4 MiB and stopped with Ctrl-C. `ping` stops after about 5 seconds and returns its statistics; before, it timed out.
- `show history` without `begin` reads the last 10 minutes instead of streaming the whole history. The `history` action returns one JSON event per device.
- Reads fail with a clear error when the router answers `"<word>" is unknown`, instead of returning that text as data.
- The fleet audit, `ntp`, `logs` and the firmware snapshot find NTP and syslog servers in running-config when `show ntp` / `show syslog` do not list them (fw 4.1.1). An NTP server must be an IP address or a name with a dot.
- The setup wizard reports a syslog push as configured only when the router confirms it.
- `npm test` no longer depends on `ISLAND_READ_ONLY` or the OS keychain of the shell it runs in.
- MCP tool errors now set `isError: true` (bad params, unknown device, router errors, inventory errors, read-only refusals), with the same JSON body as before.
- A `devices.json` with broken JSON or invalid entries is now an error that names the file and each problem (validated with Zod: unique non-empty `id`, `host`, `username`, `authMethod` `password`|`key`, `port` 1–65535 defaulting to 22). Before, it silently fell back to the default router at `192.168.2.1`. Only a missing file uses the `ROUTER_*` env fallback. Note: entries without `authMethod` are now rejected; add `"authMethod": "password"`.
- The guided installer no longer overwrites an unusable `devices.json`. Before, broken JSON was read as "no routers" and the next save replaced the file, dropping every other router. Now setup shows the problem and asks: **Move it aside and continue** (renamed to `devices.json.corrupt-<UTC time>`, nothing deleted) or **Stop so I can fix it** (nothing changed). The save step itself also refuses to replace an unusable file.
- SSH reads return as soon as the router prompt appears instead of waiting out a fixed silence timer, so commands finish much faster. A firmware `update` waits for the prompt itself (up to 30 minutes), so a long pause mid-download is no longer mistaken for completion. A dropped SSH session now fails at once with a clear error instead of hanging until a timeout, and an SSH channel error can no longer crash the process.
- Prompt detection now accepts a prompt with no hostname (a bare `>` or `#`), which a live Island Router sends. Before, reads on such a router never saw the prompt: every command waited out the silence timer, the session pool's prompt check timed out so idle sessions were never reused, and a firmware `update` could only end at its hard timeout. Found by the live router suite.
- Write error detection now catches the Island reply `"<word>" is unknown.  Try "?"`, so a rejected config command stops before `write memory`.
- ANSI/VT100 escape codes, backspaces, and carriage-return overwrites are stripped from router output before echo and prompt lines are removed. Output lines that merely end in `#` are no longer dropped as prompts.
- Docs: skill examples that named commands or parameters that do not exist now match the tools (`set-syslog --server-ip`, `set_syslog` with `server_ip`, `set-ntp --server`, `set_ntp` with `ntp_server`, no `save-baseline`). Examples that sent config commands such as `write network` or `history ...` through `command` (which only runs allowlisted `show` commands) now say to use a direct SSH session. Syslog examples use level 5 (informational on Island, 6 is debug), and the Promtail example sets `listen_protocol: udp`. `SECURITY.md` lists `0.8.x` as the supported line.

### Changed
- **`add_dhcp` no longer takes `hostname`** (`--hostname` in `island-axi`), and its result has no `hostname`. Router fw 4.1.1 accepts a name but drops it without an error. Calls that still pass one get an `unknown param` / unknown flag error.
- Calls to the same router (host:port) run one at a time, so concurrent writes cannot interleave. This now also holds across programs: the MCP server, `island-axi`, the ADK agents and setup share a lock file per router (`~/.island-router/locks`, or `ISLAND_LOCK_DIR`). A call waits up to 60 s for another program, then fails with `Router … is busy` (`ROUTER_BUSY` in `island-axi`, `router_busy: true` over MCP) naming the holder; nothing is sent to the router. Locks left by a crashed program are cleared automatically.
- The MCP server reuses an idle SSH session for up to 30 seconds (only after a successful call and a prompt check at the global prompt); `ISLAND_SSH_POOL=off` turns this off. Sessions close on SIGINT/SIGTERM or when the MCP host closes stdio. `island-axi` still opens one connection per command.
- The MCP server re-reads `devices.json` when it changes, so inventory edits apply without a restart.
- `island-axi` loads `devices.json` only when a command needs it and reports problems as `CONFIG_ERROR`; router rejections are `ROUTER_REJECTED`.
- MCP tool registration moved from `src/server.ts` to `src/mcpServer.ts` (`createIslandMcpServer`); `src/server.ts` is the stdio entrypoint.
- A read whose reply is a router error (`% …` on the first line) now fails with `Router refused '<command>': …` (`ROUTER_REJECTED` in `island-axi`, `router_refused: true` over MCP) instead of returning empty parsed data. When the read-only login is in use, the error says so and how to switch back to admin.
- Docs: the README has a "What it cannot do" section (Island app-only users, groups, filters and schedules; settings with no configure action; raw commands; unsaved changes; the read-only `user` login; scheduling; first-time access; RFC 3164 syslog in the local Grafana stack). The shipped `island-axi` skill has a matching "Cannot do" list, and the CLI, fleet, firmware, traffic ETL and observability skills say which steps need the Island app or a direct SSH session.


### Added
- `npm run test:live`: opt-in, read-only checks against a real router (`ISLAND_LIVE_TEST=1`). Never part of `npm test` or CI. When the device has `readOnlyLogin`, it also lists the allowed `show` commands that login may not run (command names only).
- Audit records say who: `actor` (`os_user`, `machine`, `pid`, MCP `client` name/version, optional `label` from `ISLAND_AUDIT_ACTOR`) and `router_user` (the router login used). Self-reported by the local machine, not an authenticated identity.
- Optional read-only login for reads: `"readOnlyLogin": { "username": "user", "authMethod": "password" }` in `devices.json` makes every read (MCP `island_query`, `island-axi` reads, fleet audit, firmware snapshot) log in as Island's read-only `user` account; writes keep the `admin` login. Its password is a separate keychain entry (`router:<id>:read`) or `ROUTER_READ_PASS` (`ROUTER_READ_KEY` for keys) and never falls back to the admin password. Setup offers it after the admin login verifies, tests it, and removes it (and its keychain entry) when declined, on Fresh reset, or on rename. With no `devices.json`, `ROUTER_READ_USER` / `ROUTER_READ_PASS` turn it on. The MCP server pools one idle session per login, so a read-only session is never reused for a write.
- `island-agent` command for the ADK workflows (`fleet-audit`, `firmware-preflight`). `@google/adk` stays an optional peer dependency; without it `island-agent` prints how to install it instead of crashing. `npm run agent` uses the same launcher.

---

## [0.8.0] — 2026-12-11

### Added
- The guided installer can register the MCP server with Claude Code (user scope) through `claude mcp add-json`, alongside Cursor, Claude Desktop, and Antigravity. It does not edit `~/.claude.json` directly, because a running Claude Code session rewrites that file. If the `claude` CLI is missing or the command fails, the installer prints the exact command to run. `CLAUDE_CONFIG_DIR` is respected.

### Fixed
- Local Grafana stack: Loki 3.4 refused to start because the generated `loki-config.yaml` turned on retention without `compactor.delete_request_store`, so it restarted in a loop and stored no router logs. The config now sets `delete_request_store: filesystem`. Existing installs: run `npx island-router-mcp`, choose "Add or reconfigure Grafana", or add that line under `compactor:` in `~/.island-router/observability/loki-config.yaml` and run `docker compose up -d` there.
- The `island-axi` SessionStart hooks step now really installs the hooks (it passed no path before, so nothing was written) and says which of Claude Code, Codex, and OpenCode got them. Under `npx` it no longer reports success: it prints `npm install -g island-router-mcp` and `island-axi setup hooks` instead.
- Router passwords with a single quote plus `\`, `"` or `$` are now written to `.env` in a form `dotenv` reads back exactly. A value that no `.env` quoting can hold (single, double and backtick quotes together) is refused with advice to use the keychain or SSH key login. If your router password contains a single quote plus `\`, `"` or `$` and was saved in .env by 0.7.0 or earlier, re-enter it with "Update router credentials".
- After "Update router credentials", the router you just set up becomes the default in `devices.json`, and a pinned host key fingerprint is kept when the address and port are unchanged. The installer tells you when an older entry is still in the file.
- A custom config directory must be inside your home folder. When you pick one, the installer prints the `ISLAND_DEVICE_INVENTORY` command for terminal use, and `island-axi` now also reads the `.env` next to that inventory.
- Commands the installer prints (`status`, `neighbors`, `set-syslog`, "test later") use the `npx -y -p island-router-mcp island-axi ...` form when you ran the installer through `npx`.
- The cancel message lists what was already changed (including Docker Compose and router writes) and also shows on Ctrl+C during a spinner, instead of claiming nothing changed. Each file, keychain entry and AI host is listed as soon as it is written, so a Ctrl+C partway through a step still reports it.
- SSH failures are told apart: untrusted host key (with the exact `ssh` / `ssh-keyscan` steps), changed host key, missing key file, passphrase-protected key, unreadable key, rejected key or password, and unreachable router.
- After a failed login the installer waits out the router's 60-second login cooldown before retrying, and defaults the menu to "Re-enter".
- A write error in one AI host (for example a file where a folder should be) no longer aborts the installer; that host gets a copy-ready manual snippet and the others continue.
- If Claude Code registration fails after the old entry was removed, the installer says so and prints the command to add it back.
- The installer warns when `ROUTER_PASS` is set in your shell, because it overrides the password saved in the keychain.
- The Grafana summary no longer says "Running" when health checks did not pass, names `docker compose up failed` when that is the cause, shows the real path of the Grafana password file, and warns when `show syslog` does not list the server after a push.
- When the router step is skipped on a re-run, the summary says "Saved earlier (not re-checked this run)" instead of "Saved (unverified)".
- Prompt text matches behaviour: the password hint mentions the OS keychain, and the syslog level prompt uses the router's own level names.
- Unknown installer options (for example `npx island-router-mcp --bogus`) now exit with code 2 and a message instead of starting the wizard.

### Changed
- When the router's SSH host key is unknown, the installer offers "Trust this router's key and save it". It shows the fingerprint, asks for a separate yes (default No), then pins it as `hostKeyFingerprint` in `devices.json`.
- Renaming the router in "Update router credentials" replaces the old `devices.json` entry and deletes its saved keychain password, instead of keeping both.
- Fresh reset now asks for confirmation and lists what it deletes. Nothing is deleted until the new router settings are saved, so cancelling earlier leaves the old setup intact. It also runs `docker compose down` (data volumes kept) before removing `observability/`.
- Re-running the Grafana step keeps the saved admin password by default, because Grafana only applies a new one when it first creates its data. Choosing a new password now applies it inside the running Grafana (`grafana cli admin reset-admin-password --password-from-stdin`), or explains how when Grafana is not running. Until Grafana accepts a new password, `observability/.env` marks it pending (`ISLAND_GRAFANA_PASSWORD_PENDING=1`) and later runs retry the reset, even when you choose Keep. Fresh reset writes the old password (and any pending mark) back to `observability/.env` right after clearing, so cancelling or skipping the Grafana step cannot lose it.
- The default router syslog level is now 5 (informational) instead of 6, which on Island Router means debug.

---

## [0.7.0] — 2026-12-10

### Security
- Bumped transitive `express-rate-limit` from 8.7.1 to 8.7.5 to clear GHSA-cppf-2hm6-mrvm and CVE-2026-126204.
- Bumped transitive `qs` from 6.16.1 to 6.16.2 to clear CVE-2026-110910.
- The guided installer now saves the router SSH password in the OS keychain (macOS Keychain, Windows Credential Manager, Linux Secret Service) through `@napi-rs/keyring`, instead of plain text in `.env`. When no keychain is available (headless Linux, WSL, Docker) or `ISLAND_KEYCHAIN=off`, it falls back to the private `0600` `.env` and says so.
- Existing installs: the next installer run moves a plain-text `ROUTER_PASS` from `~/.island-router/.env` into the keychain, and deletes it from `.env` only after the keychain copy reads back.
- On Linux the keychain is pinned to Secret Service, so a password is never put in the kernel keyring, which is wiped at logout.
- Fresh reset also removes the router password from the keychain.

### Added
- Unit tests covering CLI output parsers (`test/parsers.test.ts`), core query/configure dispatch and validators (`test/core-dispatch.test.ts`), AXI CLI commands (`test/cli-commands.test.ts`), and device inventory loading (`test/devices.test.ts`), raising statement coverage above 80% with an enforced 80% statement coverage threshold in `vitest.config.ts`.
- `GOVERNANCE.md` documenting project roles, decision-making, and OIDC release access continuity, plus a Roadmap section in `README.md` and DCO 1.1 sign-off / signed release tag guidance in `CONTRIBUTING.md` for OpenSSF Best Practices Silver alignment.

### Changed
- The SSH layer looks up the password in this order: explicit argument, `ROUTER_PASS`, OS keychain. A missing password now tells the user how to fix it.
- Re-running the installer offers "leave blank to keep the saved one" at the password prompt.
- When the router rejects an SSH key, the installer explains that the router probably lacks the public key and steers the retry toward password login.
- The router name prompt now says it is your own label, not a serial number.
- The summary card shows where the password was saved.
- Bumped runtime dependency `dotenv` from 17.4.0 to 18.0.10 and dev dependency `typescript` from 5.9.3 to 7.0.2.

---

## [0.6.3] — 2026-12-02

### Security
- Added property-based fuzz testing (`fast-check` in `test/fuzz.test.ts`) covering all input validators (`src/core/validate.ts`), command allowlist (`src/allowedCommands.ts`), filesystem path confinement (`src/safePath.ts`), and all 18 CLI output parsers (`src/parsers/*`).
- Declared `registry-url: https://registry.npmjs.org` in `.github/workflows/release.yml` (preserving OIDC Trusted Publishing by unsetting the placeholder `NPM_CONFIG_USERCONFIG`) for OpenSSF Scorecard Packaging verification.
- Added `.github/CODEOWNERS` alongside stricter `main` branch protection rules and GitHub Immutable Releases.

### Changed
- Added the OpenSSF Best Practices Passing badge (`17418`) to `README.md` and documented the PR testing policy in `CONTRIBUTING.md`.

---

## [0.6.2] — 2026-12-02

### Security
- Enforced SSH host-key verification by default (`~/.ssh/known_hosts`, `ROUTER_KNOWN_HOSTS`, or per-device `hostKeyFingerprint`) with explicit opt-in (`ISLAND_SSH_INSECURE_HOST_KEY=true`) for lab environments.
- Hardened interactive-shell input validation across validators and `src/islandSsh.ts` to reject control characters and newline injection, and enforced symlink-safe filesystem path confinement in `src/safePath.ts`.
- Isolated optional Grafana credentials in `0600` `observability/.env`, bound local Loki/Grafana ports to `127.0.0.1`, and removed plaintext password examples from MCP configuration docs.
- Pinned all GitHub Actions to immutable commit SHAs, added OpenSSF Scorecard monitoring alongside CodeQL (JavaScript/TypeScript + Actions), and added SLSA build provenance attestations (`actions/attest-build-provenance`) to GitHub Releases.

### Changed
- Added `SECURITY.md`, `CODE_OF_CONDUCT.md`, and structured `.github/ISSUE_TEMPLATE/` forms (bug report, feature request, and security advisory redirect) to reach 100% GitHub Community Health compliance.
- Polished `README.md` with CI/CodeQL/Scorecard/npm/Node/MIT badges, a Mermaid architecture diagram, updated SSH host-key environment variables, and safer MCP config documentation.
- Updated `REPOMAP.md` action count (`19 read actions`) and top-level community health files; added `graphify-out/` to `.gitignore`.

---

## [0.6.1] — 2026-12-02

### Changed
- Bump `vitest` and `@vitest/coverage-v8` to 5.1.2 (coupled peer versions).
- Bumped `@clack/prompts` 0.10 -> 1.9; adapted installer prompts (`src/installer/prompts.ts`) to clack 1.x validator and spinner APIs.
- Bumped `@types/node`, minor/patch npm dependencies, and GitHub Actions workflow versions (`actions/checkout@v7`, `actions/setup-node@v7`, `actions/upload-artifact@v7`, `actions/download-artifact@v8`, `github/codeql-action@v4`, `actions/dependency-review-action@v5`).

---

## [0.6.0] — 2026-12-02

### Added
- **CI/CD, Security, and OIDC Release Automation (`.github/`, `scripts/`)**:
  - Added `.github/workflows/ci.yml` running a Node.js `22` / `24` matrix for strict TypeScript typechecking (`src/` + `test/` via `tsconfig.typecheck.json`), build, Vitest V8 coverage (`vitest.config.ts` + `@vitest/coverage-v8`) with `$GITHUB_STEP_SUMMARY` reporting and artifact upload, repository invariant checks (`scripts/verify-repo-invariants.mjs`), isolated tarball + 3-binary smoke tests without optional peer `@google/adk` (`scripts/smoke-pack.mjs`), `npm audit --audit-level=high`, and PR `dependency-review-action`.
  - Added `.github/workflows/codeql.yml` for push, PR, and weekly `javascript-typescript` (`security-extended`) CodeQL static analysis.
  - Added `.github/workflows/release.yml` for tag-driven (`v*.*.*`) and manual `dry_run` releases using npm Trusted Publishing (OIDC + SLSA provenance) and automated GitHub Releases with `CHANGELOG.md` extraction (`scripts/extract-changelog.mjs`) and `SHA256SUMS.txt`.
  - Added `.github/dependabot.yml` (grouped weekly npm and GitHub Actions updates), `.github/pull_request_template.md`, root MIT `LICENSE`, and npm provenance metadata (`license`, `repository`, `homepage`, `bugs`) + `prepack`/`prepublishOnly` scripts in `package.json`.
- **One-step guided installer (`npx island-router-mcp` / `build/cli/install.js`)**:
  - Branded, colourful terminal wizard (`@clack/prompts` + `picocolors`) with `Step X of Y` progress headers, animated spinners, `NO_COLOR`/`FORCE_COLOR` support, narrow/ASCII fallback, and completion summary card.
  - Guided Island Router onboarding with inline validation (`src/core/validate.ts`, `src/safePath.ts`), live SSH `show version` probe (`withSession()` + `parseVersion()`), 60-second SSH rate-limit recovery, atomic writes, and `0700` `~/.island-router/` + `0600` `.env` (auto single-quoting `!`, `@`, `^`, `&`).
  - Auto-detection and non-destructive merge with timestamped `.bak.<timestamp>` backups for Cursor (`mcpServers`), Claude Desktop (`mcpServers`), and Antigravity (top-level entry), plus graceful malformed-JSON recovery.
  - Optional `island-axi` SessionStart hook setup via `installSessionStartHooks()` (`axi-sdk-js`).
  - Opt-in Grafana observability setup (default: Skip) supporting either a local Docker Compose stack (Loki `3.4.0`, Promtail `3.4.0`, Grafana `11.5.0` with non-default password and health probes) or an existing Grafana/syslog receiver, with opt-in `show history` traffic ETL panels, custom operator monitoring priorities, and explicitly confirmed router syslog push via `configSyslog()`.
  - Default inventory & `.env` fallback to `~/.island-router/` in `src/devices.ts` when `ISLAND_DEVICE_INVENTORY` is unset and `./devices.json` does not exist.
  - Comprehensive Vitest unit and integration suite (`test/installer-*.test.ts`) covering all installer PRD requirements.
- **Firmware 4.1 compatibility and architectural documentation**:
  - Validated and documented compatibility across firmware versions 2.3.2 through 4.1+.
  - Documented firmware 4.1 features across skills and README:
    - **OceanView™ Fleet Dashboard**: Centralized real-time multi-site monitoring and Island Hopping.
    - **Cross Connect & Multicasting**: Patent-pending targeted inter-VLAN/LAN communication without flat-network security compromises.
    - **PPPoE Support**: WAN interface PPPoE configuration.
  - Enhanced `skill-firmware-differ` with complete `v2.3.2 → v4.1` upgrade planning, compatibility diffing, and rollback steps.
  - Aligned `skill-network-fleet` with OceanView™ multi-site monitoring capabilities.
  - Added unit test suite `test/system.test.ts` covering firmware 4.1 and 2.3.2 `show version` parsing.
- **VLAN management actions** (official CLI 2.3.2):
  - `vlans` — query action parsing configured VLAN interfaces from `show running-config` and merging operational status from `show interface summary`
  - `create_vlan` — configure action to provision VLAN sub-interfaces (`interface vlan<id>`, `parent <iface>`, `ip autoconfig lan`, `ip address <cidr>`, `ip dhcp-server`, optional scope/lease/description, `end`, `write memory`)
  - `delete_vlan` — configure action to delete VLAN sub-interfaces (`no interface vlan<id>`, `write memory`)
  - AXI: `island-axi vlans`, `island-axi configure create-vlan ... --confirm`, `island-axi configure delete-vlan ... --confirm`
  - MCP: `vlans`, `create_vlan`, `delete_vlan` in `island_actions` catalog
- **Subscriber & IoT device discovery**:
  - `subscribers` — query action combining ARP (`show ip neighbors`), DHCP reservations (`show ip dhcp-reservations csv`), DHCP leases (`show stats json dhcpd`), and native Island subscriber SSDP/mDNS history fingerprinting (`show history first %m format json`)
  - Heuristic classifier with OUI, hostname, and destination domain tagging (`iot`, `media`, `infrastructure`, `compute`, `unknown`)
  - AXI: `island-axi subscribers [--category <cat>] [--time <range>] [--limit N]`
  - MCP: `subscribers` action with `category` and `time` params
- **Core Fleet Compliance, Drift & Firmware Snapshot Engines (`src/core/fleet.ts`, `src/core/firmware.ts`)**:
  - Exposed on **MCP** (`island_query` with `action: "audit"` and `action: "firmware_snapshot"`) and **`island-axi`** (`island-axi audit [--baseline-file <path>]`, `island-axi firmware-snapshot [--full]`) so every harness (Claude Code, Cursor, Antigravity, Codex, OpenCode, Claude Desktop) gets zero-token compliance, context-aware config drift (`normalizeConfigLines`, `computeConfigDrift`), and firmware pre-flight/post-flight verification (`captureFirmwareSnapshot`, `diffFirmwareSnapshots`) with zero API keys
  - Single-session SSH batching (`withSession`) for audit and firmware snapshots
- **Google ADK Autonomous Workflows (`@google/adk`) (`src/agents/`)**:
  - Native ADK `FunctionTool` wrappers (`createIslandAdkTools`) over `src/core/` with `requireConfirmation: true` (Human-in-the-Loop interrupt gate) on `island_configure`
  - Progressive `SkillToolset` loader (`createIslandSkillToolset`) exposing `.agent/skills/` reference docs to ADK agents
  - **Fleet Auditor Workflow (`fleetAuditorAgent.ts`)** & **Firmware Upgrade Workflow (`firmwareUpgradeAgent.ts`)** with keyless deterministic fallback nodes (`deterministic_remediation_planner`, `deterministic_firmware_planner`) when no Gemini API key is configured, plus `enforcePreflightBeforeUpdateCallback` runtime guardrail
  - Strict CLI runner (`npm run agent` / `src/agents/cli.ts`) and offline trajectory unit tests (`test/agents.test.ts`)
  - `@google/adk` configured as an optional `peerDependency` with transitive vulnerability `overrides` (`0` `npm audit` advisories)
- **Firmware update actions** (official CLI 2.3.2):
  - `update` — `update [<url>]` checks for newer firmware and installs if found; optional URL/filename
  - `clear_update` — `clear update` stops a stuck/incomplete update
  - AXI: `configure update [--url ...] --confirm`, `configure clear-update --confirm`
  - MCP: same actions via `island_configure` with `confirmation_phrase: "apply_change"`
- **Progressive MCP tool calling** — `island_actions` catalog/describe; invoke tools take `params` instead of every action field

### Security
- Removed unused `puppeteer` and upgraded `@modelcontextprotocol/sdk`, `axi-sdk-js`, `zod`, and `vitest` so known dependency advisories clear
- Upgraded `zod` to 4.6.7 and pinned `ajv` 8.20.0, `jose` 6.2.5, and `raw-body` 4.0.0 so open Aikido dependency findings clear. Runtime is Node.js 22+ because `raw-body` 4 drops Node 20
- Inventory and private-key file reads stay inside the working directory or home directory
- Firmware update URL is allowlisted and passed as a separate argument
- Python router clients reject unknown SSH host keys (`known_hosts` or `ROUTER_KNOWN_HOSTS`)

### Fixed
- Fixed Island Router CLI command parameter order in `configAddDhcp` to `ip dhcp-reserve <ip> <mac>`.
- Fixed SSH prompt detection in `src/islandSsh.ts` to support custom router hostnames and trimmed prompt suffixes.
- Enhanced subscriber classifier in `src/parsers/subscribers.ts` to evaluate infrastructure/compute keywords against device identity (hostname, description, vendor) rather than visited destination domains.
- Added dual-stack IPv4/IPv6 support and parent status inheritance to VLAN parser in `src/parsers/vlans.ts`.
- Catalog examples use RFC 5737 documentation IPv4; query/configure specs share a helper so SonarCloud no longer flags copy-paste duplication in `actionCatalog.ts`
- Fixed firmware version parser in `src/parsers/system.ts` to strip redundant prefix tokens so version strings like `4.1` and `2.3.2` parse cleanly without trailing `version` prefixes.

### Removed
- **PostHog telemetry & dependencies**: Removed `src/posthog.ts`, `src/posthogLogs.ts`, `posthog-node`, and PostHog-only `@opentelemetry/*` packages so the published `island-router-mcp` package ships with zero third-party telemetry.
- **Non-Island skills**: Purged generic and cloud skills (`skill-finops-gcp`, `skill-mcp-orchestrator`, `skill-mcp-builder`, `skill-meta-pipeline`, `skill-knowledge-harvester`, `skill-homelab-pi`) and sanitized all remaining skills and documentation to be strictly Island Router-specific.

### Changed
- **npm package prep (`0.6.0`)**: Renamed package to `island-router-mcp`, removed `"private": true`, and registered default bin `"island-router-mcp": "./build/cli/install.js"` alongside `island-mcp-server` and `island-axi`.
- **README**: shorter agent-first overview. Action schemas stay in `island_actions` and `island-axi --help`.
- **Breaking MCP:** `island_query` / `island_configure` no longer accept per-action top-level fields (`mac`, `command`, …). Pass them in `params`. Call `island_actions` (optional `query` / `kind`) for the compact catalog, or `action=<name>` for the full schema and example. Validation errors return JSON (`error`, `required`, `optional`, `example`, `help`) instead of throwing.
- **Agent orientation**: added `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`; rewrote `REPOMAP.md`; expanded `CODING-STANDARDS.md` with dual-surface (MCP + AXI) extension playbooks and doc hygiene rules
- **Skill discovery**: `.agent/skills/README.md` catalog; `.agents/skills` symlink for Codex/OpenCode-compatible skill roots
- **Allowlist single source of truth**: `src/allowedCommands.ts` shared by MCP and `island-axi` (removes duplicated lists)
- **Skills / docs**: firmware update workflow aligned with https://docs.islandrouter.com/island-router-cli-2.3.2/commands/update.md

## [0.5.0] — 2026-07-14

### Changed
- **Core-first architecture**: extracted `src/core/` (`query`, `configure`, `session`, `validate`) as the single source of router actions
- **MCP is a thin adapter** over `dispatchQuery` / `dispatchConfigure` — prefer `island-axi` for agents
- **AXI CLI** calls the same core; presentation (TOON fields, help, truncation) stays in `src/cli/`
- Bumped version to `0.5.0`

## [0.4.0] — 2026-07-14

### Added
- **`island-axi` CLI** — AXI-compliant ([axi.md](https://axi.md/)) agent-facing shell interface with TOON output via `axi-sdk-js`
  - Content-first home view (device inventory + contextual `help[]`)
  - Commands: `devices`, `status`, `interfaces`, `neighbors`, `routes`, `logs`, `config`, `config-diff`, `vpns`, `dhcp`, `ntp`, `dns-redirects`, `ping`, `show`, `configure`, `setup`
  - Minimal default schemas, `--fields`, `--limit`, `--full` truncation escape hatch
  - Structured errors on stdout; unknown flags fail loud
  - `configure … --confirm` for non-interactive mutations
  - `setup hooks` for Claude Code / Codex / OpenCode SessionStart ambient context
- **Skills**: `skills/island-axi/SKILL.md` + `.agent/skills/island-axi`, plus vendored `.agent/skills/axi` design guide
- Shared `src/devices.ts` inventory loader used by MCP server and CLI
- Unit tests (`vitest`) for flag parsing, home view, and allowlist helpers

### Changed
- Bumped server version to `0.4.0`
- `package.json` exposes `island-axi` bin alongside `island-mcp-server`

---

## [0.3.0] — 2026-04-03

### Added
- **5 new query actions** in `island_query`:
  - `dhcp_reservations` — DHCP reservations in parse-friendly CSV format
  - `speedtest` — speed test history
  - `history` — event history in JSON format with `time` parameter for range (e.g., `1h`, `1d`, `1w`)
  - `config_diff` — side-by-side running vs startup config diff
  - `ntp` — full NTP status (config + sync status + associations)
- **6 new configure actions** in `island_configure`:
  - `set_hostname` — set router hostname
  - `set_auto_update` — configure auto-update schedule (days + time)
  - `set_led` — set LED brightness (0-100)
  - `set_timezone` — set system timezone
  - `set_ntp` — set NTP server address
  - `remove_syslog` — remove syslog server configuration
- **9 new show commands** added to `ALLOWED_SHOW_COMMANDS`:
  - `show version history`, `show running-config differences`, `show ntp associations`, `show ntp status`, `show packages detail`, `show interface transceivers diagnostics`, `show ip recommendations`, `show ssh-client-keys detail`, `show config email`
- **Syslog level reference table** in SKILL.md (numeric 0-7 with descriptions)
- **History Instance Management** section in SKILL.md — full ETL export documentation (`history <instance> interval/filter/output-format/url`)
- **Default values table** in SKILL.md from official guide (DHCP lease 1800s, backup interval 3600s, VPN port 51820, LED level 100, etc.)
- Input validation helpers: `validateMac()`, `validateIp()`, `validateSafe()`

### Changed
- **SKILL.md**: Complete rewrite aligned with official 260-page CLI Reference Guide (firmware 2.3.2):
  - CLI mode model corrected from 4-level Cisco hierarchy to **2 contexts** (Global + Interface)
  - All `configure terminal` references removed from documentation and automation examples
  - `end` documented as exiting **interface context** (not config mode)
  - Device fingerprinting (`ip ident4/6`) clarified as SSDP/mDNS-based
  - DNS over HTTPS limitation documented (Island does NOT intercept DoH)
  - `show log` syntax expanded with all 10 combining options; `where` supports regex
  - VPN peer sub-commands documented (remote-ip, local-ip, route, shutdown, unapproved, visible)
- **server.ts**: Removed `configure terminal` / `end` calls from all 3 existing config handlers (`configAddDhcp`, `configRemoveDhcp`, `configSyslog`) — config commands run directly from the global prompt per the official guide
- **CODING-STANDARDS.md**: Updated for 2-context CLI model, expanded "Discovered Capabilities" to reflect newly implemented actions, updated CLI syntax corrections table
- **REPOMAP.md**: Updated architecture diagram and data flow to reflect new actions and corrected CLI model
- **README.md**: Updated tool tables with all new query and configure actions, corrected CLI terminology, added official guide reference

### Fixed
- **🔴 Critical: Syslog level format** — changed from broken string enum (`"info"`, `"warning"`) to **numeric 0-7** matching the official guide. Previous string values would produce `% Invalid input` on the router.
- Syslog server command already uses colon separator (fixed in prior version)
- `configSyslog()` response now includes `level_name` for human-readable output alongside the numeric level

## [0.2.0] — 2025-04-01

### Changed
- **Meta-tool architecture**: Consolidated 13 individual tools into 3 meta-tools (`island_list_devices`, `island_query`, `island_configure`) to reduce token overhead by ~80%.
- `island_query` dispatches via `action` enum: `status`, `interfaces`, `neighbors`, `routes`, `logs`, `config`, `vpns`, `command`, `ping`.
- `island_configure` dispatches via `action` enum: `add_dhcp`, `remove_dhcp`, `set_syslog`.
- Bumped server version to `0.2.0`.
- Updated README to document meta-tool pattern and rationale.

## [0.1.0] — 2025-04-01

### Added
- Initial release of the Island Router MCP server.
- **SSH client** (`islandSsh.ts`): Interactive shell sessions via ssh2's `shell()` (not `exec()`), with pager auto-dismiss, prompt detection, and session lifecycle management.
- **Parsers**: Structured JSON extraction from CLI output for interfaces, routes, neighbors, logs, and syslog config.
- **13 MCP tools**: `island_list_devices`, `island_show_status`, `island_show_interfaces`, `island_show_neighbors`, `island_show_routes`, `island_show_logs`, `island_show_config`, `island_show_vpns`, `island_run_command`, `island_ping`, `island_add_dhcp_reservation`, `island_remove_dhcp_reservation`, `island_configure_syslog`.
- **Safety**: Write operations guarded by `confirmation_phrase: "apply_change"`, allowlisted show commands, input validation for MAC/IP, shell metacharacter rejection.
- **Device inventory**: JSON-based multi-device config with password and SSH key auth support, env-var fallback.
- **Agent skill**: `.agent/skills/island-router-cli/SKILL.md` — comprehensive CLI reference for firmware 2.3.2.
- **Antigravity integration**: `mcp_config.json` entry for stdio transport.
