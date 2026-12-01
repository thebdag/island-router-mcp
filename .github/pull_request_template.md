## Summary

<!-- Briefly describe what changed and why. -->

## Verification

- [ ] `npm run typecheck`
- [ ] `npm run build`
- [ ] `npm test`
- [ ] `npm run verify:invariants`
- [ ] `npm run verify:pack`

## Agent / Contributor Checklist

- [ ] New router capabilities implemented once in `src/core/` and registered in `src/core/actionCatalog.ts` (if applicable)
- [ ] Both MCP and `island-axi` surfaces wired to core (if applicable)
- [ ] Raw show allowlist updated only in `src/allowedCommands.ts` (if applicable)
- [ ] No `configure terminal` in configuration paths; config mutations persist via `write memory`
- [ ] `skills/island-axi/SKILL.md` and `.agent/skills/island-axi/SKILL.md` remain identical
- [ ] `CHANGELOG.md` and relevant docs (`CODING-STANDARDS.md`, `REPOMAP.md`, `README.md`) updated
