# Contributing

This project is designed for humans and coding agents. Start with [`AGENTS.md`](AGENTS.md) (rules, commands, definition of done), then [`REPOMAP.md`](REPOMAP.md) (layout).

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

## Commits and licensing

PRs are squash-merged, so the PR title becomes the commit message. It must follow [Conventional Commits](https://www.conventionalcommits.org/), e.g. `fix(ntp): read the fw 4.1.1 source table`; CI checks it. Allowed types are listed in [`AGENTS.md`](AGENTS.md) → Judgment.

By opening a pull request you confirm that you have the right to submit the contribution and that it is licensed under the project's [MIT License](LICENSE) (inbound = outbound). No sign-off line is required.

See [`GOVERNANCE.md`](GOVERNANCE.md) for project roles and decision-making, and [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) for community guidelines.

Never commit `devices.json`, `.env`, `build/`, or secrets (`npm run verify:invariants` fails on tracked ones).
