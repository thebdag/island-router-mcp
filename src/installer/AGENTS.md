# src/installer: guided setup wizard

- The only interactive code (`@clack/prompts`). Keep it separate from operational AXI/MCP code, which never prompts.
- A direct call to a `config*` function (the syslog push) must go through `auditWriteAttempt` + `assertWritesAllowed`, like `dispatchConfigure`.
- Write `.env` values with `formatEnvValue` (`steps/storage.ts`). Passwords go to the OS keychain, never into `devices.json`.
- Requirements and rationale: `docs/prd/guided-installer-prd.md`.
