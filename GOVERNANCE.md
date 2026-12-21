# Governance

This document describes the governance model, roles, decision-making process, and access-continuity practices for **island-router-mcp**.

## Roles and Responsibilities

| Role | Scope | Current Members |
| --- | --- | --- |
| **Maintainer** | Roadmap direction, pull request review and merge, security advisory triage and disclosure, release tagging (`vX.Y.Z`), and repository administration. | [@thebdag](https://github.com/thebdag) |
| **Contributor** | Proposing issues, bug fixes, tests, documentation improvements, and features via pull requests under the [MIT License](LICENSE) (see [CONTRIBUTING.md](CONTRIBUTING.md#commits-and-licensing)). | Community contributors |

## Decision-Making Process

- **Day-to-day changes** (bug fixes, parsers, tests, documentation): Submitted via pull request, validated by CI (`typecheck`, `build`, `test:coverage`, `verify:invariants`, `verify:pack`, `npm audit`, and CodeQL), and reviewed before merge into `main`.
- **Architecture and breaking changes**: Discussed in a GitHub Issue or PR referencing [`AGENTS.md`](AGENTS.md) and [`docs/standards/`](docs/standards/) so the shared core (`src/core/`) and all surfaces (`island-axi`, MCP, optional ADK workflows) remain consistent.
- **Security fixes**: Handled privately per [`SECURITY.md`](SECURITY.md) via GitHub Private Vulnerability Reporting and coordinated disclosure.

## Becoming a Co-Maintainer & Access Continuity

- Contributors who demonstrate sustained, high-quality contributions (code, reviews, tests, or documentation) and adhere to the [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) may be invited to become co-maintainers.
- **Account security**: All maintainers must enable multi-factor authentication (2FA) on GitHub and npm.
- **Release & package continuity**: npm releases are published exclusively through **GitHub Actions OIDC Trusted Publishing** (`.github/workflows/release.yml`) with SLSA provenance and GitHub Immutable Releases — no long-lived npm publish tokens are stored in repository secrets or on local machines. Any maintainer with GitHub repository admin access and 2FA can cut releases without secret handoffs.
- **Bus factor**: The project currently has 1 primary maintainer (`@thebdag`) and actively welcomes co-maintainers to increase bus factor to ≥ 2.

## Related Documents

- [`CONTRIBUTING.md`](CONTRIBUTING.md) — setup, testing policy, contribution licensing, and release workflow
- [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) — community behavior expectations
- [`SECURITY.md`](SECURITY.md) — threat model and vulnerability reporting process
