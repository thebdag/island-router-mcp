# AGENTS.md

Orientation for AI coding agents working in **island-router-mcp**.

## Read first (in order)

1. **This file** — how to work here
2. [`REPOMAP.md`](REPOMAP.md) — layout, entrypoints, architecture
3. [`CODING-STANDARDS.md`](CODING-STANDARDS.md) — conventions + Island CLI gotchas
4. [`CHANGELOG.md`](CHANGELOG.md) — what changed recently

Deep references (load on demand via skills):

| Need | Skill / path |
| --- | --- |
| Agent shell CLI (`island-axi`) | `.agent/skills/island-axi/SKILL.md` or `skills/island-axi/SKILL.md` |
| AXI design principles | `.agent/skills/axi/SKILL.md` · [axi.md](https://axi.md/) |
| Full Island Router CLI (fw 2.3.2 - 4.1) | `.agent/skills/island-router-cli/SKILL.md` |

Skill roots: `.agent/skills/` (primary) and `.agents/skills/` (symlink — Codex/OpenCode compatible).

## Architecture: core + thin surfaces

```
island-axi (primary for agents)     MCP (optional adapter)
        └─────────────┬─────────────┘
                      ▼
                 src/core/          ← add router actions HERE
         (query.ts, configure.ts, actionCatalog.ts, session, validate)
                      │
        devices · islandSsh · parsers · allowedCommands
```

| Surface | Entrypoint | Role | Writes guarded by |
| --- | --- | --- | --- |
| **AXI CLI** | `island-axi` / `node build/cli/island-axi.js` | **Primary** agent interface (TOON) | `--confirm` |
| **MCP** | `node build/server.js` | Thin adapter for MCP-only hosts | `confirmation_phrase: "apply_change"` |

What both surfaces cannot do (Island app-only objects, settings with no action, raw commands): README → "What it cannot do".

Shared core (`src/core/`):

- `query.ts` / `configure.ts` — all router actions (`dispatchQuery`, `dispatchConfigure`)
- `actionCatalog.ts` — MCP discovery (list/describe/param pick + error schemas)
- `session.ts` (per-router mutex, MCP session pool) / `routerLock.ts` (cross-process lock file) / `validate.ts` / `syslog.ts`
- `cliErrors.ts` (stop before `write memory` on router errors) / `audit.ts` / `readOnly.ts`
- Plus `src/devices.ts`, `islandSsh.ts`, `parsers/*`, `allowedCommands.ts`

When you add a capability: implement once in `src/core/`, add an `ActionSpec` in `actionCatalog.ts`, then wire MCP enums + AXI command presentation.

## Critical Island CLI rules (do not violate)

- **Not Cisco IOS.** Config commands run from the **global** prompt. Do **not** wrap with `configure terminal` / `end`.
- `end` only exits **interface** context.
- Syslog levels are **numeric 0–7**, never string names (`info`, `warning`).
- SSH must use interactive `shell()` + `terminal length 0` (see `islandSsh.ts`).
- Persist config with `write memory` after mutations.

## How to extend (decision tree)

```
New router capability?
├─ Read-only?
│  ├─ Parser in src/parsers/ (if structured)
│  ├─ Handler + dispatchQuery case in src/core/query.ts
│  ├─ ActionSpec in src/core/actionCatalog.ts (name, summary, params, example)
│  ├─ MCP: QUERY_ACTIONS enum (server imports from core); do not add invoke fields
│  ├─ AXI: present in src/cli/commands/ + island-axi.ts + help.ts
│  └─ Allowlist: src/allowedCommands.ts if raw show
└─ Write?
   ├─ Handler + dispatchConfigure in src/core/configure.ts
   ├─ Validate in core/validate (before SSH)
   ├─ ActionSpec in src/core/actionCatalog.ts
   ├─ MCP: CONFIGURE_ACTIONS + confirmation_phrase; params via catalog
   ├─ AXI: configure <kebab> + --confirm presentation
   └─ Global prompt → assertCliSuccess (ConfigStep) → write memory → verify
```

## Commands agents should run

```bash
npm install
npm run typecheck          # tsc across src/ and test/
npm run build              # required before running bins
npm test                   # vitest unit tests
npm run test:coverage      # vitest with v8 coverage report
# ISLAND_LIVE_TEST=1 npm run test:live   # opt-in, read-only, needs a reachable router (humans only)
npm run verify:invariants  # repo/skill/CLI invariant checks
npm run verify:pack        # isolated npm pack + binary smoke test
npm start                  # MCP server (stdio)
node build/cli/island-axi.js          # AXI home (devices + help)
node build/cli/island-axi.js --help
```

Secrets: router password in the OS keychain (`src/credentialStore.ts`, service `island-router-mcp`, account `router:<device id>`; the optional read-only login uses `router:<device id>:read`), else `ROUTER_PASS` / `ROUTER_KEY` (`ROUTER_READ_PASS` / `ROUTER_READ_KEY` for the read-only login). Reads go through `withReadSession` + `runRead`/`runReads` (`src/core/reads.ts`); writes stay on `withSession` with the admin login. Tests run with `ISLAND_KEYCHAIN=off` and inject an in-memory store; never touch the real keychain in tests. The only exception is the opt-in live suite (`test/live/`, `npm run test:live`), which a person runs against their own router with their saved password; it is never part of `npm test` or CI and is read-only. Never commit secrets.

## Definition of done (agent PRs)

- [ ] `npm run typecheck`, `npm run build`, `npm test`, and `npm run verify:invariants` pass
- [ ] Action implemented in `src/core/` (not duplicated in MCP/CLI)
- [ ] `ActionSpec` added in `src/core/actionCatalog.ts` (MCP discovery)
- [ ] MCP + AXI surfaces wired to the new core action
- [ ] Allowlist only in `src/allowedCommands.ts`
- [ ] No `configure terminal` in new config paths
- [ ] `CHANGELOG.md` updated under Unreleased or next version
- [ ] Action inventory in `CODING-STANDARDS.md` updated if actions added
- [ ] Skills updated if agent-facing usage changed (`island-axi` / `island-router-cli`)

## Prefer

- Small, focused diffs; reuse parsers and `withSession`
- AXI principles for CLI: TOON (via axi-sdk-js), minimal fields, truncation + `--full`, definitive empty states, contextual `help[]`
- Meta-tools on MCP (do not add a new top-level tool per action)

## Avoid

- Interactive prompts in CLI or MCP
- Logging passwords / writing secrets to stdout
- Silent unknown flags (fail loud)
- Duplicating allowlists or device loaders
