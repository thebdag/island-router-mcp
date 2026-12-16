# Security Policy

## Supported Versions

Only the latest `0.8.x` minor release line receives security fixes.

| Version | Supported |
| --- | --- |
| `0.8.x` | :white_check_mark: Yes |
| `< 0.8.0` | :x: No |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues, discussions, or pull requests.

Instead, use GitHub Private Vulnerability Reporting:

- **Submit a report:** [https://github.com/thebdag/island-router-mcp/security/advisories/new](https://github.com/thebdag/island-router-mcp/security/advisories/new)

Please include:
- Affected component (`island-axi`, MCP server, guided installer, ADK agents, or core SSH/parser layer)
- Reproduction steps, proof of concept, or affected command/input
- Potential impact and suggested mitigation (if known)

### Response Timeline

- **Acknowledgment:** Within 72 hours of submission
- **Triage & initial assessment:** Within 7 calendar days
- **Coordinated disclosure:** We work with reporters to validate fixes, publish a patched release, and credit reporters (if desired) in the resulting GitHub Security Advisory before public disclosure

## Security Architecture & Threat Model

`island-router-mcp` is a local-first automation bridge between AI coding agents and Island Router SSH management interfaces. Because router credentials and configuration commands carry high blast radius, the codebase enforces layered controls by default:

### 1. SSH Transport & Host-Key Verification
- SSH connections verify router host keys against `~/.ssh/known_hosts`, a custom file specified via `ROUTER_KNOWN_HOSTS`, or a per-device `hostKeyFingerprint` entry in `devices.json`.
- When a router's host key is unknown, the guided installer can pin the fingerprint it received (trust on first use). It asks for explicit confirmation (default No) and warns to do this only on your own network. A pinned fingerprint makes every later connection refuse any other key.
- Unknown or mismatched host keys are rejected by default to prevent MITM attacks.
- Disabling verification for isolated lab setups requires an explicit opt-in (`ISLAND_SSH_INSECURE_HOST_KEY=true`).

### 2. Command Allowlisting & Injection Prevention
- Read-only `show` execution is restricted to a single shared allowlist in `src/allowedCommands.ts` used by both `island-axi` and the MCP server.
- All user- and model-supplied parameters (IPs, MACs, hostnames, VLAN IDs, URLs, commands) are validated before opening an SSH session (`src/core/validate.ts`), rejecting control characters, newlines, and shell metacharacters across validators and `src/islandSsh.ts`.
- Interactive shell commands never execute via unescaped local shell interpolation.

### 3. Explicit Non-Interactive Write Guards
- Every mutating router operation requires an explicit, surface-specific confirmation gate:
  - **`island-axi`**: `--confirm` flag on `configure` commands
  - **MCP (`island_configure`)**: `confirmation_phrase: "apply_change"`
  - **Google ADK agents**: `requireConfirmation: true` (Human-in-the-Loop interrupt gate) plus pre-flight snapshot guardrails before firmware updates
- Mutations execute from Island Router's global prompt (never Cisco `configure terminal`) and persist via `write memory` only after every config command's reply is checked for router errors; a rejected command stops the action before anything is saved. The change is then read back: a reply the tool does not know, or a read-back that contradicts the change, is reported as not confirmed, and a read-back that fails adds a warning to the result and the audit record.
- `ISLAND_READ_ONLY=true` refuses every write on every surface (MCP, `island-axi`, ADK agents, and the guided installer's syslog push) before any SSH connection.
- Every write attempt (ok, unconfirmed, error, or denied) is recorded as one redacted JSON line on stderr or in `ISLAND_AUDIT_LOG`; audit records never go to stdout. The audit file is kept owner-only (`0600`); if it can't be, records go to stderr instead. Each record names who made the attempt: `actor` (OS account, machine, process id, MCP client name, optional `ISLAND_AUDIT_ACTOR` label) and `router_user` (the router login used). These are self-reported by the local machine, not authenticated identities.
- Least-privilege reads: a device with `readOnlyLogin` reads through Island's read-only `user` account, so only writes use the `admin` login. The read-only password is a separate keychain entry (`router:<id>:read`) or `ROUTER_READ_PASS`, and never falls back to the admin password. A router error reply to a read fails the call instead of returning empty data.
- Calls to the same router are serialized, so concurrent writes cannot interleave.

### 4. Local-First Credential & Service Isolation
- The guided installer stores the router SSH passwords (admin and the optional read-only login) in the OS keychain (macOS Keychain, Windows Credential Manager, or Linux Secret Service). It falls back to `~/.island-router/.env` with `0600` permissions (in a `0700` directory) only when no keychain is available or `ISLAND_KEYCHAIN=off`. Plain-text `ROUTER_PASS` values from older installs are moved into the keychain on the next installer run.
- Router secrets are never written to `devices.json`, MCP client configs, or stdout/stderr.
- Optional local observability stacks isolate Grafana credentials in `observability/.env` (`0600`) and bind Loki and Grafana HTTP ports to loopback (`127.0.0.1`) so dashboards are not exposed to the LAN by default.
- The published package contains zero third-party telemetry.
- `island-agent` plans locally by default. Router data goes to a model only with the explicit `--use-llm` flag, never because an API key is present in the environment. With the flag, the audit report or firmware snapshot (including the running-config, unredacted) and the result of any read-only query the model runs go to Google's Gemini API; a stderr notice names the model first, and a missing key stops the run before any router is read. The workflow functions in `src/agents/` follow the same rule: they use an LLM only when the caller passes `model`. See README → "Agents (optional)".

### 5. Filesystem Path Confinement
- File reads and writes for device inventories, SSH private keys, and baseline files pass through `src/safePath.ts`, which resolves symlinks and confines access within permitted working or home directories to prevent path traversal.

### 6. Supply Chain & Release Integrity
- Releases are published to npm using **OIDC Trusted Publishing with SLSA provenance** and signed `SHA256SUMS.txt` release artifacts (`.github/workflows/release.yml`).
- All GitHub Actions workflows pin third-party actions to immutable commit SHAs and run under least-privilege `GITHUB_TOKEN` permissions.
- Continuous static analysis and supply-chain verification run via **CodeQL** (`security-extended`), **OpenSSF Scorecard**, `npm audit --audit-level=high`, `dependency-review-action`, and Dependabot.
