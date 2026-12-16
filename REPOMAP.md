# Repository Map

> Agent/human orientation. For workflow rules see [`AGENTS.md`](AGENTS.md).

## Project

**island-router-mcp** — Unofficial MCP server + AXI CLI for Island Router (fw 2.3.2 - 4.1+). Not affiliated with Island Technology Inc.

| | |
| --- | --- |
| Stack | TypeScript · Node 22+ · ESM · ssh2 · Zod · MCP SDK · axi-sdk-js |
| Surfaces | MCP (`island-mcp-server`) · AXI CLI (`island-axi`) |
| Agent docs | `AGENTS.md` → this file → `CODING-STANDARDS.md` → `CHANGELOG.md` |
| Skills | `.agent/skills/` (also `.agents/skills/` symlink) |

## Directory Structure

```
island-router-mcp/
├── AGENTS.md / CLAUDE.md     # Agent entrypoints
├── CODE_OF_CONDUCT.md
├── CONTRIBUTING.md
├── SECURITY.md
├── REPOMAP.md                # ← You are here
├── CODING-STANDARDS.md
├── CHANGELOG.md
├── README.md
│
├── .github/                  # GitHub Actions (CI, CodeQL, Scorecard, OIDC Release), Dependabot, issue/PR templates
├── .agent/skills/            # Primary skill tree (Cursor / Antigravity)
├── .agents/skills/           # → symlink to ../.agent/skills (Codex / OpenCode)
├── skills/island-axi/        # Installable AXI skill (npx skills add …)
│
├── src/
│   ├── core/                 # ★ Shared action core (add capabilities here)
│   │   ├── query.ts          # dispatchQuery + read handlers (read-only login, checked reads)
│   │   ├── reads.ts          # runRead/runReads: fail on router error replies (RouterReadError)
│   │   ├── configure.ts      # dispatchConfigure + write handlers
│   │   ├── fleet.ts          # Deterministic compliance, context-aware drift & remediation
│   │   ├── firmware.ts       # Pre/post-upgrade snapshots, regression diff & runbooks
│   │   ├── actionCatalog.ts  # MCP list/describe + param pick
│   │   ├── cliErrors.ts      # Router error detection before write memory
│   │   ├── audit.ts          # Write-attempt JSONL audit log (redacted; actor + router_user)
│   │   ├── readOnly.ts       # ISLAND_READ_ONLY guard
│   │   ├── session.ts        # withSession / withReadSession: per-router mutex + idle pool per login
│   │   ├── routerLock.ts     # Cross-process per-router lock file (ROUTER_BUSY after 60 s)
│   │   ├── validate.ts / syslog.ts / index.ts
│   ├── server.ts             # MCP stdio entrypoint
│   ├── mcpServer.ts          # Thin MCP adapter (4 meta-tools)
│   ├── devices.ts            # Shared inventory
│   ├── allowedCommands.ts    # Shared show allowlist (edit once)
│   ├── islandSsh.ts          # SSH interactive shell
│   ├── cli/                  # island-axi presentation + guided installer bin
│   │   ├── island-axi.ts
│   │   ├── install.ts        # default npx bin (`npx island-router-mcp`)
│   │   ├── home.ts, help.ts, args.ts, format.ts, session.ts
│   │   └── commands/         # AXI wrappers around core
│   ├── installer/            # One-step guided installer (UI, adapters, steps, templates)
│   │   ├── index.ts, ui.ts, prompts.ts
│   │   ├── steps/            # router, storage, aiClients, axiHooks, grafana
│   │   └── templates/        # observability.ts (Loki/Promtail/Grafana/Compose)
│   ├── agents/               # Google ADK (@google/adk) autonomous workflows
│   │   ├── tools.ts          # Native ADK FunctionTools + SkillToolset over core
│   │   ├── fleetAuditorAgent.ts     # Fleet drift & compliance workflow (0-token healthy path)
│   │   ├── firmwareUpgradeAgent.ts  # Pre-flight snapshot + guarded upgrade workflow
│   │   ├── cli.ts            # ADK workflow CLI runner (runAgentCli)
│   │   ├── launcher.ts       # `island-agent` bin: explains a missing optional @google/adk
│   │   └── index.ts
│   └── parsers/              # Pure CLI → typed data
│
├── scripts/                  # Zero-dependency CI/release helpers (invariants, pack smoke test, coverage, changelog)
├── test/                     # vitest (no live router required)
│   ├── helpers/              # shared test helpers (installer prompt scripting)
│   └── live/                 # opt-in read-only real-router suite (`npm run test:live`)
├── devices.example.json
├── devices.json              # gitignored
├── package.json              # bins: island-router-mcp, island-mcp-server, island-axi
└── build/                    # tsc output (gitignored)
```

## Entrypoints

| File | Role | Run |
| --- | --- | --- |
| `src/core/` | Shared router actions | imported |
| `src/cli/install.ts` | Guided installer (default `npx` bin) | `npx island-router-mcp` / `node build/cli/install.js` |
| `src/cli/island-axi.ts` | AXI CLI (primary for agents) | `node build/cli/island-axi.js` |
| `src/server.ts` | MCP stdio entrypoint | `npm start` / `node build/server.js` |
| `src/mcpServer.ts` | Thin MCP adapter (`createIslandMcpServer`) | imported |
| `src/devices.ts` | Inventory load + Zod validation + reload loader | imported |
| `src/allowedCommands.ts` | Show allowlist | imported |
| `src/islandSsh.ts` | SSH session | imported |
| `src/parsers/*.ts` | Output parsers | imported |

## Architecture (core-first)

```
┌──────────────────────┐     ┌──────────────────────┐
│ MCP (optional)       │     │ island-axi (primary) │
│ progressive meta-tools│     │ TOON + help[]        │
└──────────┬───────────┘     └──────────┬───────────┘
           │                            │
           └────────────┬───────────────┘
                        ▼
                   src/core/
            dispatchQuery / dispatchConfigure
                        │
         devices · parsers · allowedCommands · islandSsh
                        ▼
         Island Router (Global + Interface · no conf t)
```

### MCP (progressive meta-tools)

| Tool | Role |
| --- | --- |
| `island_list_devices` | Inventory, no SSH |
| `island_actions` | Compact catalog or per-action schema (`action=<name>`), no SSH |
| `island_query` | 19 read actions via `action` + `params` (including `vlans`, `subscribers`, `audit`, and `firmware_snapshot`) |
| `island_configure` | 15 write actions; `params` + `confirmation_phrase=apply_change` |

### AXI CLI

| Command | Role |
| --- | --- |
| (none) / `devices` | Content-first inventory + help |
| `status` … `show` | Reads with minimal schemas / truncation |
| `configure … --confirm` | Writes |
| `setup hooks` | SessionStart ambient context |

Full action tables: `CODING-STANDARDS.md`.

## Skills catalog

| Skill | When to load |
| --- | --- |
| `island-axi` | Using/extending the AXI CLI |
| `axi` | Designing agent-ergonomic CLI output |
| `island-router-cli` | Exact Island CLI syntax (fw 2.3.2 - 4.1) |
| `skill-network-fleet` | Multi-device Island Router drift / backups |
| `skill-firmware-differ` | Island Router firmware upgrade runbooks |
| `skill-network-traffic-etl` | Island Router traffic ETL pipelines |
| `skill-observability-pipeline` | Island Router syslog → Grafana |

Index: `.agent/skills/README.md`.

## Data flow

**Read:** tool/CLI → `openSession` → `runCommand` → parser → JSON/TOON → `closeSession`

**Write:** read-only check → validate → global-prompt config cmd → `assertCliSuccess` → `write memory` → verify show → structured result (audited)

## Extend checklist (summary)

1. Parser (if needed) in `src/parsers/`
3. **Core handler** in `src/core/query.ts` or `configure.ts` (+ dispatch)
4. **Catalog spec** in `src/core/actionCatalog.ts` (MCP discovery / slim invoke)
5. MCP: action already flows if added to `QUERY_ACTIONS` / `CONFIGURE_ACTIONS` + catalog
6. AXI: presentation command in `src/cli/commands/` + register + `help.ts`
7. Allowlist only via `src/allowedCommands.ts`
8. Docs: `CODING-STANDARDS.md`, `CHANGELOG.md`, skills if UX changed
9. `npm run build && npm test`

See `AGENTS.md` for the full decision tree and definition of done.

## Build & Run

```bash
npm install && npm run typecheck && npm run build
npm test
npm run test:coverage
npm run verify:invariants && npm run verify:pack
npm start
node build/cli/island-axi.js
```
