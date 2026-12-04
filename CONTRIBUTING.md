# Contributing

This project is designed for humans and coding agents. Start with [`AGENTS.md`](AGENTS.md), then [`REPOMAP.md`](REPOMAP.md) and [`CODING-STANDARDS.md`](CODING-STANDARDS.md).

## Setup

```bash
npm install
cp devices.example.json devices.json   # then edit credentials
npm run typecheck
npm run build
npm test
npm run verify:invariants
npm run verify:pack
```

## Testing

Every pull request that adds a feature or fixes a bug must include corresponding Vitest unit or regression tests in `test/` and pass `npm run typecheck`, `npm run test:coverage` (minimum **80% statement coverage** enforced in `vitest.config.ts`), and `npm run verify:invariants`.

## Releases

Signed git tags (`git tag -s vX.Y.Z -m "vX.Y.Z"`) trigger `.github/workflows/release.yml`, which validates tag/version parity, runs the full verification + tarball smoke gate, publishes to npm via Trusted Publishing (OIDC + SLSA provenance), and creates an immutable GitHub Release with `CHANGELOG.md` notes, `SHA256SUMS.txt`, and Sigstore provenance bundles. You can run a safe dry-run anytime via the workflow's `workflow_dispatch` trigger (`dry_run: true`).

## Surfaces

- **Core** — `src/core/` (implement router actions here)
- **AXI CLI (primary)** — `node build/cli/island-axi.js` / `island-axi`
- **MCP (adapter)** — `npm start` → `build/server.js`

Wire both surfaces to core; do not duplicate SSH logic. Allowlist: `src/allowedCommands.ts`.

## Docs to update with code

| Change | Update |
| --- | --- |
| New query/configure action | `CODING-STANDARDS.md` inventory, `CHANGELOG.md`, often `README.md` |
| New CLI command | `src/cli/help.ts`, `skills/island-axi/SKILL.md`, `.agent/skills/island-axi/SKILL.md` |
| Layout / architecture | `REPOMAP.md` |
| Agent workflow | `AGENTS.md` |

## Commits & Developer Certificate of Origin (DCO)

Use [Conventional Commits](https://www.conventionalcommits.org/): `feat:`, `fix:`, `docs:`, `refactor:`, `chore:`, `test:`.

All contributions must include a [Developer Certificate of Origin (DCO 1.1)](https://developercertificate.org/) sign-off line certifying you have the right to submit the code under the project's MIT license:

```bash
git commit -s -m "feat: add parser test"
# Adds: Signed-off-by: Your Name <you@example.com>
```

See [`GOVERNANCE.md`](GOVERNANCE.md) for project roles and decision-making, and [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) for community guidelines.

Never commit `devices.json`, `build/`, or secrets.
