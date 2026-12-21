# AGENTS.md

Instructions for AI coding agents in **island-router-mcp**: an unofficial MCP server and agent CLI (`island-axi`) that manage Island Routers over SSH. Not affiliated with Island Technology Inc.

Folder rules live in the nearest `AGENTS.md`: `src/core/`, `src/cli/`, `src/parsers/`, `src/installer/`, `test/`. Rules with no exceptions are code, not prose: `npm run verify:invariants`, tests, and CI.

## Layout

```
src/core/          shared router actions: add capabilities here
src/cli/           island-axi presentation (+ install.ts, the setup wizard bin)
src/installer/     guided setup wizard (the only interactive code)
src/parsers/       pure CLI text → typed data
src/agents/        optional Google ADK workflows (island-agent)
src/server.ts      MCP stdio entrypoint · src/mcpServer.ts thin MCP adapter
src/islandSsh.ts   SSH shell sessions · src/allowedCommands.ts show allowlist · src/devices.ts inventory
test/              vitest, no router needed · test/live/ opt-in real-router suite
scripts/           CI checks, release helpers, agent hooks
docs/standards/    deep references (load on demand)
```

Full map: `REPOMAP.md`.

## Verify

```bash
npm ci                     # install exactly what package-lock.json pins
npm run typecheck          # tsc over src/ and test/
npm run build              # required before running bins and verify:invariants
npm test                   # vitest unit tests
npm run verify:invariants  # repo rules: scripts/verify-repo-invariants.mjs
npm run test:coverage      # CI gate: ≥ 80% statements
npm run verify:pack        # packed tarball + bin smoke test
```

`npm run test:live` talks to a real router: humans only. In Claude Code, a Stop hook runs typecheck, build, invariants and tests when code changed (`.claude/settings.json`).

## Architecture

- Implement each router action once in `src/core/`, add its `ActionSpec` in `src/core/actionCatalog.ts`, then wire both surfaces: MCP and `island-axi`. Steps: `src/core/AGENTS.md`.
- MCP keeps 4 progressive meta-tools (`island_list_devices`, `island_actions`, `island_query`, `island_configure`). A new action adds no tool and no per-action invoke fields.
- The Island Router is **not Cisco IOS**: config commands run at the global prompt (never `configure terminal`), `end` only leaves interface context, syslog levels are numeric 0–7, and changes persist only after `write memory`. Details: `docs/standards/island-cli.md`.

## Naming

| Thing | Convention | Example |
| --- | --- | --- |
| Files | `camelCase.ts`; bin entry files may match the bin name | `islandSsh.ts`, `cli/island-axi.ts` |
| Types / interfaces | `PascalCase` | `DeviceConfig` |
| Constants | `UPPER_SNAKE_CASE` | `ALLOWED_SHOW_COMMANDS` |
| MCP tools | `island_` + `snake_case` | `island_query` |
| Core actions | `snake_case` | `add_dhcp` |
| AXI commands | `kebab-case` | `config-diff` |

## Secrets

Router passwords live in the OS keychain (`src/credentialStore.ts`, service `island-router-mcp`), else `ROUTER_PASS` / `ROUTER_KEY` (`ROUTER_READ_PASS` / `ROUTER_READ_KEY` for the read-only login). Never log, print or commit them.

## Judgment

- Small, focused diffs. Reuse parsers, `withSession` / `withReadSession`, and validators.
- No interactive prompts outside `src/installer/`. Unknown flags and bad input fail loudly.
- Keep dependencies minimal: no HTTP frameworks, ORMs, telemetry SDKs or utility libraries without a strong reason.
- PR titles (squash-merged into `main`) use Conventional Commits: `type(scope): summary` with type `feat`, `fix`, `docs`, `refactor`, `chore`, `test`, `perf`, `ci`, `build` or `revert`.

## Definition of done

- The Verify commands pass, and every feature or fix has a Vitest test in `test/`.
- `CHANGELOG.md` is updated under `[Unreleased]` for any user- or agent-visible change.
- Agent-facing CLI changes update `src/cli/help.ts` and both copies of the `island-axi` skill.
- `README.md` / `REPOMAP.md` are updated when public usage or layout changes.

## Deep references

| Need | Where |
| --- | --- |
| Island CLI semantics, syntax gotchas, show allowlist | `docs/standards/island-cli.md`, `.agent/skills/island-router-cli/SKILL.md` |
| SSH transport (`islandSsh.ts`, sessions, locks) | `docs/standards/ssh-transport.md` |
| Write results (`saveChange`, `verified`, `warning`) and audit | `docs/standards/write-safety.md` |
| Operating or extending `island-axi` | `.agent/skills/island-axi/SKILL.md` |
| AXI CLI design | `.agent/skills/axi/SKILL.md` |
| What the tools cannot do | `README.md` → "What it cannot do" |

Skill roots: `.agent/skills/` and `.agents/skills/` (symlink).

## Learning Loop

- Do not append directly to `AGENTS.md` or any standing rule file during a task.
- Log candidate learnings only in the current PR description or a temporary, gitignored session note.
- At task completion or PR review, propose at most 3 concrete promotions: a linter/hook for invariants, or a 1-2 line edit to the narrowest `AGENTS.md` for recurring judgment calls.
- Apply promotions only after human approval.

Standing rule files: every `AGENTS.md` and `CLAUDE.md`, and `docs/standards/`. Session notes go in `.agent-notes/` (gitignored). PRs have a "Candidate learnings" section. In Claude Code, editing a standing rule file asks a human first.
