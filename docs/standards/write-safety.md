# Write result semantics

Reference, loaded on demand. The write checklist lives in `src/core/AGENTS.md`; this file defines what a write reports.

Never report success unless the router's own reply shows it, and never report failure for something that was saved. Use `saveChange` in `src/core/configure.ts`.

- **Result flag** (`applied`, `configured`, `removed`, `deleted`, `updated`, `cleared`): `true` when the change is done, `false` when the router shows that it is not, `null` when that is not confirmed.
- **`verified`**: the result of reading the change back after `write memory`.
- **`warning`**: says what is wrong. The audit record is `unconfirmed` when there is a `warning` and the flag is not `true`.
- **`unexpected_replies`**: a reply that is neither an error nor in `HARMLESS_REPLY_PATTERNS` (`src/core/cliErrors.ts`) goes here, and only a matching read-back can still make the flag `true`.
- **Unknown state**: a missing or unreliable reply is an error that says the state is unknown.
- **After `write memory`**: a failure there is not an error. The change is reported as saved, but not verified.
- **Firmware lifecycle**: `update` / `clear_update` do not `write memory`; they return `show version` as verification.

## Audit and read-only mode

- `dispatchConfigure` enforces `ISLAND_READ_ONLY` and writes the audit record. Adapters pass `{ surface }` and may wrap with `auditWriteAttempt` to audit pre-dispatch failures (nested attempts log once).
- Any write that calls a `config*` function directly (the installer's syslog push) must do the same: `auditWriteAttempt` + `assertWritesAllowed`.
