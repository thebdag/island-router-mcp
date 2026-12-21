# src/cli: island-axi presentation

Commands here format core results and hold no router logic: call core through `callCore()`. `install.ts` only launches the setup wizard (`src/installer/`).

- Register each command in `island-axi.ts` and give it `--help` text in `help.ts`.
- Output TOON through `axi-sdk-js`. Never print ad-hoc JSON to stdout.
- Default to 3–4 fields plus `count`; truncate large bodies with a `--full` hint; empty results say `0 … found`; add contextual `help[]`.
- Unknown flags → `AxiError`, exit 2, listing the valid flags.
- Writes: `configure <kebab-action>` maps to the snake_case core action and needs `--confirm`. Never prompt.
- Changed agent-facing usage → update `skills/island-axi/SKILL.md` and copy it to `.agent/skills/island-axi/SKILL.md`.

Design reference: `.agent/skills/axi/SKILL.md`.
