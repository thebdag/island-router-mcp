# Coding Standards

Development conventions for the Island Router MCP Server + `island-axi` CLI.

> **Agent entry:** [`AGENTS.md`](AGENTS.md) · **Map:** [`REPOMAP.md`](REPOMAP.md)  
> **Canonical CLI reference:** `.agent/skills/island-router-cli/SKILL.md` (fw 2.3.2 - 4.1)

---

## Language & Runtime

- **TypeScript** with `strict: true` — no implicit `any`, no unchecked nulls.
- **Node.js 22+** with ESM (`"type": "module"` in package.json).
- **Module resolution**: `NodeNext` — all local imports must use `.js` extensions.
- **Target**: `ES2022` — use modern syntax (`??`, `?.`, `using`, top-level await).

## Project Structure

```
src/
  core/                 # ★ Shared router actions (source of truth)
  server.ts             # MCP stdio entrypoint (banner, pool, shutdown)
  mcpServer.ts          # Thin MCP adapter — progressive meta-tools
  devices.ts            # Shared device inventory loader (cwd + ~/.island-router fallback)
  allowedCommands.ts    # Shared show allowlist
  islandSsh.ts          # SSH session lifecycle — no business logic
  cli/                  # island-axi presentation + install.ts entrypoint
  installer/            # Guided interactive onboarding wizard (strictly separate from operational AXI/MCP)
  parsers/              # Pure CLI → typed data
```

- **core/** — implement new router ops here (`dispatchQuery` / `dispatchConfigure`) and add an `ActionSpec` in `actionCatalog.ts`.
- **mcpServer.ts / server.ts** — MCP schemas + call into core; no SSH/business logic.
- **cli/** — flag parsing, truncation, `help[]`; call core via `callCore()`.
- **Parsers** — pure `(raw: string) => StructuredType[]`. No SSH / I/O imports.
- **islandSsh.ts** — connection + command execution only.
- **allowedCommands.ts** — edit here only.

## Naming Conventions

| Thing | Convention | Example |
|---|---|---|
| Files | `camelCase.ts` | `islandSsh.ts` |
| Parser files | `camelCase.ts` in `parsers/` | `parsers/interfaces.ts` |
| CLI command files | `camelCase.ts` in `cli/commands/` | `cli/commands/dnsRedirects.ts` |
| Functions | `camelCase` | `parseNeighbors()` |
| Interfaces/Types | `PascalCase` | `DeviceConfig`, `ShellSession` |
| Constants | `UPPER_SNAKE_CASE` | `ALLOWED_SHOW_COMMANDS` |
| MCP tool names | `snake_case` prefixed with `island_` | `island_query` |
| MCP / configure actions | `snake_case` | `add_dhcp`, `set_syslog` |
| AXI CLI commands | `kebab-case` | `config-diff`, `dns-redirects`, `add-dhcp` |

## Dual-surface extension playbook

Every new router capability should land on **both** surfaces unless intentionally MCP-only or CLI-only (document why in the PR).

### Adding a read (query) action

1. Parser in `src/parsers/` if structured.
2. Handler + `QUERY_ACTIONS` / `dispatchQuery` case in **`src/core/query.ts`**.
3. **`ActionSpec` in `src/core/actionCatalog.ts`** (summary, params, example). Do not add per-action fields to `island_query`.
4. MCP picks up the action via `z.enum(QUERY_ACTIONS)` in `server.ts` (no duplicate handler).
5. AXI: presentation command in `src/cli/commands/`, register in `island-axi.ts` + `help.ts`.
6. Raw show allowlist: `src/allowedCommands.ts` only.
7. Update inventories, `CHANGELOG.md`, skills if UX changed.
8. AXI defaults: 3–4 fields, `count`, definitive empty states, `help[]`, `--full`.

### Adding a write (configure) action

1. Validate in **`src/core/validate.ts`** before SSH.
2. Handler + `CONFIGURE_ACTIONS` / `dispatchConfigure` in **`src/core/configure.ts`** (run config commands through `ConfigStep` so router errors stop before `write memory`).
3. **`ActionSpec` in `src/core/actionCatalog.ts`**. Do not add per-action fields to `island_configure`.
4. MCP: confirmation_phrase only in `server.ts`; dispatch into core with `params`.
5. AXI: `configure <kebab-action>` flags + `--confirm`, map to snake_case core action.
6. Global prompt → `write memory` → verify show.
7. Prefer idempotent re-apply → success where the router allows it.
8. Update inventories, changelog, skills as above.

### AXI CLI checklist ([axi.md](https://axi.md/))

- [ ] TOON via `axi-sdk-js` (do not print ad-hoc JSON to stdout)
- [ ] Unknown flags → `AxiError` / exit 2 with valid-flag list
- [ ] Empty results → explicit `0 … found` message
- [ ] Large bodies → truncate + `--full` hint
- [ ] Mutations → `--confirm` only (never interactive)
- [ ] Per-command `--help` text in `help.ts`

## MCP Tool Design

### Progressive meta-tools

`tools/list` stays slim. Agents discover cheaply, inspect one action, then invoke.

1. **`island_list_devices`** — no parameters, no SSH, kept separate for zero-cost inventory.
2. **`island_actions`** — catalog (optional `query` / `kind`) or describe (`action=<name>`). No SSH.
3. **`island_query`** — read-only invoke: `device_id`, `action` enum, `params` record.
4. **`island_configure`** — write invoke: `device_id`, `action` enum, `confirmation_phrase: "apply_change"`, `params` record.

Per-action fields live in **`src/core/actionCatalog.ts`**, not in invoke Zod schemas. Validation / unknown-param errors return JSON with `error`, `required`, `optional`, `example`, and `help` pointing at `island_actions`.

When adding a new operation:
- **Read-only?** Add to `QUERY_ACTIONS` + handler in `src/core/query.ts` + `ActionSpec` in `actionCatalog.ts`.
- **Write?** Add to `CONFIGURE_ACTIONS` + handler in `src/core/configure.ts` + `ActionSpec` in `actionCatalog.ts`.
- **Do not** put SSH/business logic in `server.ts` or duplicate it in CLI commands.
- **Do not** register a new top-level `server.tool()` unless the schema shape is fundamentally different.
- **Do not** add per-action fields to `island_query` / `island_configure`.

### Current Action Inventory

**Query actions** (19 total):

| Action | Core handler (`src/core/`) | Description |
|---|---|---|
| `status` | `queryStatus()` | Full overview (7 show commands) |
| `interfaces` | `queryInterfaces()` | Parsed interface data (detail flag for TX/RX) |
| `neighbors` | `queryNeighbors()` | Parsed ARP table |
| `routes` | `queryRoutes()` | Parsed routing table |
| `logs` | `queryLogs()` | Parsed log entries + syslog config |
| `config` | `queryConfig()` | Full running-config text |
| `config_diff` | `queryConfigDiff()` | Running vs startup config diff |
| `vpns` | `queryVpns()` | VPN peer status |
| `dhcp_reservations` | `queryDhcpReservations()` | DHCP reservations (CSV) |
| `speedtest` | `querySpeedtest()` | Speed test history |
| `history` | `queryHistory()` | Event history (JSON, with `time` param) |
| `ntp` | `queryNtp()` | NTP config + status + associations |
| `dns_redirects` | `queryDnsRedirects()` | DNS redirect rules (hostname → server) |
| `command` | `queryCommand()` | Any allowlisted show command |
| `ping` | `queryPing()` | ICMP ping from router |
| `vlans` | `queryVlans()` | Parsed VLAN interfaces + operational status |
| `subscribers` | `querySubscribers()` | Discovered network devices with IoT classification |
| `audit` | `queryAudit()` | Deterministic compliance audit, context-aware baseline drift, and remediation plan |
| `firmware_snapshot` | `queryFirmwareSnapshot()` | Pre/post-upgrade router snapshot + deterministic upgrade runbook |

**Configure actions** (15 total):

| Action | Core handler (`src/core/`) | Description |
|---|---|---|
| `add_dhcp` | `configAddDhcp()` | Add DHCP reservation |
| `remove_dhcp` | `configRemoveDhcp()` | Remove DHCP reservation |
| `set_syslog` | `configSyslog()` | Configure syslog (numeric level 0-7) |
| `remove_syslog` | `configRemoveSyslog()` | Remove syslog server |
| `set_hostname` | `configHostname()` | Set router hostname |
| `set_auto_update` | `configAutoUpdate()` | Set update days + time |
| `update` | `configUpdate()` | Check/install firmware (`update [<url>]`) — no write memory |
| `clear_update` | `configClearUpdate()` | Clear stuck/incomplete update — no write memory |
| `set_led` | `configLed()` | Set LED brightness (0-100) |
| `set_timezone` | `configTimezone()` | Set timezone |
| `set_ntp` | `configNtp()` | Set NTP server |
| `add_dns_redirect` | `configAddDnsRedirect()` | Add DNS redirect / block hostname |
| `remove_dns_redirect` | `configRemoveDnsRedirect()` | Remove DNS redirect for a domain |
| `create_vlan` | `configCreateVlan()` | Create/configure VLAN interface (parent, CIDR, DHCP) |
| `delete_vlan` | `configDeleteVlan()` | Delete VLAN interface (`no interface vlan<id>`) |

### AXI CLI command inventory

| Command | Notes |
|---|---|
| `(home)` / `devices` | Inventory, no SSH |
| `status` | Aggregates (up/down counts) |
| `interfaces` | `--detail`, `--fields`, `--limit` |
| `neighbors` / `routes` | Minimal fields + count |
| `logs` / `config` / `config-diff` | Truncation + `--full` |
| `vpns` / `dhcp` / `ntp` / `dns-redirects` | Structured lists |
| `vlans` | List VLAN interfaces |
| `subscribers` | Discovered devices + `--category iot` filter |
| `ping` / `show` | Diagnostics / allowlisted show |
| `audit` / `firmware-snapshot` | Deterministic compliance/drift audit & firmware preflight runbook |
| `configure` | Writes; requires `--confirm` |
| `setup hooks` | Ambient SessionStart integration |

### Write Safety

All write tools must:
1. Require `confirmation_phrase: z.literal("apply_change")` (MCP) or `--confirm` (AXI).
2. Validate all user-supplied values (MAC, IP, hostnames) before sending to the router.
3. Issue config commands **directly at the global prompt** — do NOT use `configure terminal` or `end`.
4. Call `write memory` after applying **configuration** changes. Exceptions: `update` / `clear_update` (firmware lifecycle, not running-config).
5. Return verification output (e.g., `show ip dhcp-reservations` after adding a reservation; `show version` after `update`).
6. Check every config command's output with `assertCliSuccess` (use the `ConfigStep` helper in `configure.ts`) so a router error stops the action **before** `write memory`. Never return `applied/configured/removed/deleted: true` after an error. Never report success unless the router's own reply shows it, and never report failure for something that was saved. Use `saveChange` in `configure.ts`:
   - The flag (`applied`, `removed`, ...) is `true` when the change is done, `false` when the router shows that it is not, and `null` when that is not confirmed. `verified` is the result of reading the change back. `warning` says what is wrong. The audit record is `unconfirmed` when there is a `warning` and the flag is not `true`.
   - A reply that is neither an error nor in `HARMLESS_REPLY_PATTERNS` (`cliErrors.ts`) goes into `unexpected_replies`, and only a matching read-back can still make the flag `true`.
   - A missing or unreliable reply is an error that says the state is unknown. A failure after `write memory` is not an error: the change is reported as saved, but not verified.
   - After each write `runCommand` repeats `terminal length 0` to catch errors that come after the prompt. This is not proof that the write is over: a terminal may echo text that was typed ahead.
7. Multi-step interface changes must leave interface context (`end`) on failure. If the session is out of step, close it instead: the router may be waiting for an answer.
8. `dispatchConfigure` enforces `ISLAND_READ_ONLY` and writes the audit record; adapters pass `{ surface }` and may wrap with `auditWriteAttempt` to audit pre-dispatch failures (nested attempts log once). Any write that calls a `config*` function directly (the installer's syslog push) must do the same: `auditWriteAttempt` + `assertWritesAllowed`.

### Error Handling

- MCP: return structured JSON for action errors (`error`, schema fields, `help`) with `isError: true` so the model can retry without a throw.
- AXI: throw `AxiError` with code + suggestions (stdout structured error).
- Validate inputs early (before opening SSH sessions).
- Use `withSession()` to guarantee `closeSession()` runs even on errors.

## Island Router CLI Model

> ⚠️ **The Island Router is NOT Cisco IOS.** Key differences from Cisco:

| Aspect | Cisco IOS | Island Router |
|---|---|---|
| Configuration entry | `configure terminal` required | Config commands work from global prompt |
| CLI modes | EXEC → Config → Interface Config | Global context + Interface context only |
| `end` command | Returns from config to EXEC | Exits interface context to global |
| `configure terminal` | Enters config mode | Accepted but **unnecessary** |
| Syslog level | String names (`info`, `warning`) | **Numeric 0-7** (0=critical, 7=verbose) |

**Rules for config handlers:**
- **Do NOT** wrap commands in `configure terminal` → `end`. Issue commands directly.
- **Do NOT** assume separate EXEC/config mode prompts beyond interface context.
- The `interface <name>` command enters interface context; `end` returns to global.

## SSH Client Rules

1. **Always use `shell()`** — never `exec()`. The Island Router CLI is stateful.
2. **Always send `terminal length 0`** after connecting to disable the pager.
3. **Always use `withSession()`** wrapper in tool handlers for cleanup guarantees.
4. **Pager handling**: `runCommand()` auto-dismisses `--More--` prompts. If you add new pager strings, update `PAGER_PROMPTS` in `islandSsh.ts`.
5. **Prompt detection**: `openSession` learns the prompt exactly as drawn (a live fw 4.x router sends a bare `>`), and the echo of `terminal length 0` proves it. After that a read ends only when the last line is that prompt or its interface form and stays quiet for a moment; lines that merely look like a prompt are output. An unfamiliar prompt is accepted only after `interface <name>` or `hostname <name>` (and at login), only if it has a prompt's shape and shows that name or a `(context)`, and only if an empty line makes the router draw it again. Nothing is ever sent to any other unfinished line, because it may be a question: the read times out. A reply starts at its command's echo: text before it is late output of the previous command and fails with `SshLateOutputError`. `waitMs` is a silence fallback only for sessions not opened by `openSession`. Firmware `update` passes `requirePrompt: true` for a longer quiet window. Every read also has a hard timeout and an output cap (`MAX_OUTPUT_CHARS`), and rejects at once if the channel closes or errors; a session that timed out or hit the cap is `broken` and refuses further commands. A write over the cap is trimmed to its error lines and its end, never cut off.
6. **Rate-limiting**: The router enforces strict SSH rate-limiting after failed authentication attempts. If connections start failing with auth errors, wait 60+ seconds before retrying.
7. **Password quoting**: Router passwords may contain special characters (`!`, `@`, `^`, `&`). In `.env` files, wrap them in single quotes.
8. **Serialization**: `withSession()` holds a per-router (host:port) mutex and then the cross-process lock file (`src/core/routerLock.ts`), so other Island programs wait too (60 s, then `RouterBusyError`). Never call `withSession()` for the same router from inside another `withSession()` callback (it would deadlock). Entrypoints name themselves with `configureRouterLock({ owner })`.
9. **Session reuse**: only the MCP server enables the idle pool (`configureSessionPool`). A session that failed, was marked `broken`, or whose prompt probe shows interface context is closed, never reused.
10. **Interrupting (Ctrl-C)**: only `show`/`ping` are ever interrupted: when their read is abandoned, or after `interruptAfterMs` for commands that run until stopped (`ping`). Never send Ctrl-C to a write (firmware `update` above all), or after a write on the same session when a read is abandoned.

## CLI Syntax Corrections

> Verified against the official CLI Reference Guide (firmware 2.3.2).

| What was assumed | What the router actually accepts |
|---|---|
| `syslog server <IP> <port>` | `syslog server <IP>:<port>` (colon separator) |
| `syslog level info` | `syslog level <0-7>` (numeric severity, not keyword) |
| `led level <0-3>` | `led level <0-100>` (percentage, not level) |
| `auto-update schedule <cron>` | `auto-update days <day>...` + `auto-update time <hh:mm>` |
| `update check` / read-only update probe | `update` (checks for newer firmware and installs if found; optional `[<url>]`) |
| `show update` | (none) — use `show version` / `show version history`; availability check is `update` |
| `ip dns mode manual` | `ip dns mode recursive` or `https <name>` or `dnssec` |
| `configure terminal` required for config | Config commands work from any context |
| `end` returns from config to EXEC | `end` exits interface context to global |

## Parsers

- Each parser takes a `string` (raw CLI output) and returns a typed array or object.
- Parsers must be **resilient** — skip unparseable lines rather than throwing.
- Export both the parser function and its return type.
- Prefer unit tests under `test/` for non-trivial parse rules.

## Code Style

- Use `const` by default; `let` only when reassignment is needed.
- Prefer `for...of` over `.forEach()`.
- Prefer explicit returns over implicit.
- String interpolation with template literals, not concatenation.
- Trailing commas in multi-line arrays, objects, and parameters.
- Use `as const` for literal type assertions.
- Extract validators into shared helper functions (e.g., `validateMac()`, `validateIp()`).

## Documentation hygiene

When changing behavior, update the matching docs in the same PR:

| Artifact | Update when |
|---|---|
| `CHANGELOG.md` | Any user/agent-visible change |
| `CODING-STANDARDS.md` | Actions, allowlist policy, CLI model |
| `REPOMAP.md` | Layout, entrypoints, architecture |
| `AGENTS.md` | Workflow / definition of done |
| `README.md` | Public usage / tool tables |
| `skills/island-axi` + `.agent/skills/island-axi` | CLI UX for agents |
| `.agent/skills/island-router-cli` | Official CLI semantics |

Keep `.agent/skills/island-axi/SKILL.md` and `skills/island-axi/SKILL.md` identical.

## Git Conventions

- **Branch**: `main` (no develop branch for now).
- **Commits**: [Conventional Commits](https://www.conventionalcommits.org/) — `feat:`, `fix:`, `refactor:`, `docs:`, `chore:`, `test:`.
- **Never commit**: `devices.json`, `build/`, `node_modules/`, `.DS_Store`.
- **Always commit**: `package-lock.json`.

## Dependencies

- Keep dependencies minimal. Current stack:
  - `@clack/prompts` — lightweight interactive prompts for the guided installer
  - `@modelcontextprotocol/sdk` — MCP protocol
  - `axi-sdk-js` — AXI CLI runner / TOON / hooks
  - `picocolors` — minimal terminal styling
  - `ssh2` — SSH client
  - `zod` — schema validation
  - `dotenv` — `.env` for local development & `~/.island-router/.env` fallback
- Avoid HTTP frameworks, ORMs, telemetry SDKs, or utility libraries unless strictly necessary.
- Pin major versions in `package.json` (e.g., `^1.18.0`, not `*`).

## Environment Variables

| Variable | Purpose | Default |
|---|---|---|
| `ISLAND_DEVICE_INVENTORY` | Path to `devices.json` | `./devices.json`, then `~/.island-router/devices.json` |
| `ROUTER_PASS` | Fallback password (when no key auth) — quote if contains `!^&@` | — |
| `ROUTER_IP` | Fallback host (preferred) | `192.168.2.1` |
| `ROUTER_HOST` | Fallback host (legacy alias) | `192.168.2.1` |
| `ROUTER_KEY` | SSH private key content | — |
| `ROUTER_READ_PASS` | Read-only login password (`loginRole: "read"`); never falls back to `ROUTER_PASS` | — |
| `ROUTER_READ_USER` | Read-only login username for the env fallback device (turns it on) | `user` |
| `ROUTER_READ_KEY` | Read-only login private key content (`authMethod: "key"`) | — |
| `ROUTER_PORT` | Fallback port | `22` |
| `ROUTER_USER` | Fallback username | `admin` |
| `ISLAND_DEVICE_ID` | Fallback device ID | `island-default` |
| `ISLAND_READ_ONLY` | `true`/`1` refuses every configure action before SSH (`src/core/readOnly.ts`) | off |
| `ISLAND_AUDIT_LOG` | Append write-audit JSON lines to this file (confined via `resolveLocalPath`) | stderr |
| `ISLAND_AUDIT_ACTOR` | Label stored as `actor.label` in audit records (trimmed, redacted, ≤ 64 chars) | — |
| `ISLAND_SSH_POOL` | `off` disables MCP-server SSH session reuse | on (MCP server only) |
| `ISLAND_LOCK_DIR` | Cross-process router lock directory (confined via `resolveLocalPath`) | `~/.island-router/locks` |
| `ISLAND_LIVE_TEST` / `ISLAND_LIVE_DEVICE` | `1` enables the read-only live suite (`npm run test:live`); device id to test | off / first device |

`ROUTER_IP` takes precedence over `ROUTER_HOST`. Never hardcode or log secrets.

## Extending the Command Allowlist

Edit **`src/allowedCommands.ts` only** (MCP `command` + AXI `show`):

1. Only read-only `show` commands — never `clear`, `write`, `reload`, etc.
2. Prefix matching: `"show log"` also permits `"show log kernel"`, etc.
   Qualifiers are checked too: `show log clear` (erases the log) and tail mode (`show history wait`, `show log wait`, `show log end`, `show speedtest wait`) are refused, so is a quote inside a word (`"x"clear`), `show history` with no `begin` gets `begin 10m`, and `end` alone is refused. A new command with a qualifier that changes the router or never ends needs an entry in `CHECKED_COMMANDS`.
3. See `.agent/skills/island-router-cli/SKILL.md` for available show subcommands.

### Discovered Capabilities Not Yet Exposed as Actions

| Feature | Show Command | Config Command | Notes |
|---|---|---|---|
| SNMP | `show snmp` | `snmp-server community/host/user` | SNMPv1/v2c/v3 |
| Packet capture | — | `tcpdump interface <name> filter <spec>` | Live BPF capture |
| DNS over HTTPS | — | `ip dns mode https cloudflare\|google\|opendns` | Encrypted DNS |
| Port forwarding | — | `ip port-forward tcp\|udp [pub-ip:]port target` | DNAT rules |
| VPN peer mgmt | `show vpns` | `vpn peer <id> remote-ip/shutdown/visible` | WireGuard peers |
| History instances | `show history` | `history <name> interval/filter/url` | Automated ETL |
| Backup config | — | `backup url/interval/days` | Scheduled backup |
