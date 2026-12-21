# src/core: shared router actions

Each router action lives here once. MCP (`src/mcpServer.ts`), `island-axi` (`src/cli/`) and the ADK agents only present it.

## Add a read action

1. Parser in `src/parsers/` if the output is structured.
2. Handler + `QUERY_ACTIONS` entry + `dispatchQuery` case in `query.ts`. Read through `withReadSession` + `runRead`/`runReads` (`reads.ts`) so router error replies fail.
3. `ActionSpec` in `actionCatalog.ts` (name, summary, params, example). MCP picks the action up from `QUERY_ACTIONS`; add no per-action fields to `island_query`.
4. AXI command (see `src/cli/AGENTS.md`).
5. A raw `show` command goes in `src/allowedCommands.ts` only (rules: `docs/standards/island-cli.md`).

## Add a write action

1. Validate every user value in `validate.ts` before any SSH.
2. Handler + `CONFIGURE_ACTIONS` entry + `dispatchConfigure` case in `configure.ts`, on `withSession` (admin login).
3. Send each config command through `ConfigStep` so `assertCliSuccess` stops on a router error **before** `write memory`.
4. Global prompt only → `write memory` → read the change back. (`update` / `clear_update` skip `write memory`.)
5. Report with `saveChange`; never `true` after an error. Field meanings: `docs/standards/write-safety.md`.
6. Multi-step interface changes send `end` on failure; if the session is out of step, close it instead.
7. `ActionSpec` in `actionCatalog.ts`. MCP gates writes with `confirmation_phrase: "apply_change"`, AXI with `--confirm`.
8. Prefer idempotent re-apply → success where the router allows it.

## Errors and sessions

- Validate early, before opening SSH.
- Action errors are structured (`error`, `required`, `optional`, `example`, `help` → `island_actions`). MCP returns them with `isError: true`; AXI throws `AxiError` with a code and suggestions.
- Never call `withSession()` for a router inside another `withSession()` callback for the same router: it deadlocks. More: `docs/standards/ssh-transport.md`.
