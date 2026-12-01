---
title: "One-Step Guided Installer & Optional Grafana Setup — Product Requirements Document"
status: "READY"
version: "1.1.0"
created: "2026-12-01"
updated: "2026-12-01"
authors:
  - "Antigravity (PRD Author)"
  - "Repository Maintainer"
---

# PRD: One-Step Guided Installer & Optional Grafana Setup

## 1. Normative Language (RFC 2119 & RFC 8174)

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in BCP 14 [RFC2119] [RFC8174] when, and only when, they appear in all capitals, as shown here.

---

## 2. Executive Summary & Problem Statement

### 2.1 Background & Context
**island-router-mcp** provides dual agentic surfaces over a shared core (`src/core/`): the primary token-efficient CLI (`island-axi`) and an MCP stdio server (`island-mcp-server`) for AI hosts including Cursor, Claude Desktop, and Antigravity. The repository also documents a syslog-to-Grafana observability pipeline (`.agent/skills/skill-observability-pipeline/SKILL.md`) pairing Island Router numeric syslog forwarding (`0`–`7`) with Promtail, Loki, and Grafana.

Today, `package.json` is marked `"private": true` and onboarding requires cloning the repository, compiling TypeScript, manually copying `devices.example.json` to `devices.json`, hand-quoting special-character passwords in `.env`, editing host-specific MCP JSON files, and independently assembling Docker Compose manifests for Grafana observability.

### 2.2 Problem Statement
New operators face 6+ manual, error-prone setup steps across multiple tools and file formats before running their first Island Router query. Common failure points include:
1. Unquoted shell metacharacters (`!`, `@`, `^`, `&`) in `ROUTER_PASS` causing silent SSH authentication failures and triggering the Island Router's 60-second SSH rate limit.
2. Schema mismatches across AI hosts (`mcpServers` wrapper for Cursor and Claude Desktop versus top-level server entries for Antigravity).
3. High friction setting up the complementary Grafana/Loki/Promtail syslog stack, causing most users to skip observability altogether.

### 2.3 Target Outcome
An operator can initiate setup in a single command (`npx island-router-mcp`) from any directory on Node.js 20+, experience a vibrant, colourful, step-by-step guided installer with zero third-party telemetry, validate their Island Router SSH connection, wire their preferred AI hosts and `island-axi` hooks, and opt into a tailored Grafana observability setup (either a local Docker Compose stack or connection to an existing syslog/Grafana receiver).

---

## 3. Goals & Success Metrics

| Goal ID | Goal Description | Metric / Signal | Baseline | Target | Verification Method |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **G-001** | Single-step zero-clone onboarding | Shell commands needed to go from fresh machine to working MCP/AXI setup | 6+ manual commands + JSON edits | 1 command (`npx island-router-mcp`) completed in `<= 3 min` (core) or `<= 6 min` (with local Grafana) | End-to-end timed onboarding walkthrough via `npm pack` + `npx` |
| **G-002** | High first-run reliability & safety | First-run completion rate without manual file repair or config corruption | Unmeasured manual edits; frequent password/JSON errors | `>= 95%` first-run success; `0` corrupted MCP host configs on re-run or error | Automated Vitest integration tests + fault-injection suite |
| **G-003** | Delightful, colourful & accessible terminal UX | Visual design bar & terminal compatibility across macOS, Linux, and Windows | Plain README text | Branded banner, vibrant palette, step progress, spinners, summary card; `100%` clean rendering under `NO_COLOR=1` and 80-col terminals | Snapshot tests across color, `NO_COLOR`, and narrow-width streams |
| **G-004** | Frictionless opt-in Grafana observability | Time & steps to live Island Router logs in Grafana when opted in | Manual multi-file assembly from skill doc | Single guided flow generating provisioned Loki/Promtail/Grafana stack + optional router syslog push with verified `/api/health` | Docker Compose + mocked `configSyslog()` integration tests |

---

## 4. Non-Goals (Out of Scope)

- **NG-001**: Building a full-screen React/Ink TUI dashboard with multi-pane layouts; v1 uses sequential, colourful interactive prompts (`@clack/prompts` + `picocolors` or equivalent lightweight libraries) to preserve minimal dependencies and scrollback readability.
- **NG-002**: Multi-router fleet batch onboarding loops during the initial wizard; v1 configures a single primary Island Router cleanly, while additional devices remain editable in `~/.island-router/devices.json`.
- **NG-003**: Introducing interactive prompts into operational `island-axi` commands (`status`, `neighbors`, `configure`, etc.) or `island-mcp-server` stdio invocations; those surfaces remain strictly non-interactive for AI agents.
- **NG-004**: Installing Docker Engine / Docker Desktop automatically or mutating host OS firewall/`iptables` rules (e.g., port 514 redirection); rootless port `1514` is used by default for local Promtail.
- **NG-005**: Integrating native OS keychains (macOS Keychain, libsecret, Windows Credential Manager) in v1; secrets are stored in `~/.island-router/.env` with `0600` POSIX permissions.

---

## 5. Personas & User Stories

### 5.1 Actors & Personas
- **Homelab / Network Operator (Primary Human Persona)**: Manages one or more Island Routers over SSH, uses AI coding assistants (Cursor, Claude Desktop, Antigravity, or terminal agents), and wants fast setup plus discretionary Grafana log visibility without hand-editing YAML/JSON.
- **Guided Installer (`island-setup` / default `npx` bin)**: Interactive Node.js 20+ CLI orchestrator that validates inputs, runs live SSH checks, writes `~/.island-router/` config, patches AI host configs safely, and optionally provisions Grafana observability.
- **AI Agent / CI Automation (Non-Interactive Caller)**: Invokes `island-axi` or `island-mcp-server` without a TTY; relies on operational commands staying non-interactive and the installer failing fast if mistakenly run headless.

### 5.2 User Stories
- **US-001**: As a **Homelab / Network Operator**, I want to launch setup with a single `npx` command from any directory, so that I do not have to clone, build, or manually configure the repository. *(Traces to: `REQ-001`, `REQ-002`, `REQ-NFR-001`)*
- **US-002**: As a **Homelab / Network Operator**, I want the guided installer to feel delightful, colourful, and visually clear with progress indicators and spinners, so that setup is engaging and easy to follow even when waiting on SSH or Docker. *(Traces to: `REQ-004`, `REQ-005`, `REQ-006`, `REQ-007`, `REQ-008`)*
- **US-003**: As a **Homelab / Network Operator**, I want the installer to validate my Island Router credentials with a live SSH test and auto-wire my AI clients safely, so that MCP and `island-axi` work immediately without risking my existing MCP configs. *(Traces to: `REQ-009`, `REQ-010`, `REQ-011`, `REQ-012`, `REQ-013`, `REQ-014`, `REQ-015`)*
- **US-004**: As a **Homelab / Network Operator**, I want an opt-in Grafana setup step that lets me spin up a pre-configured local Docker stack or connect to my existing Grafana/syslog server, customize dashboard panels (including `show history` traffic ETL and custom monitoring priorities), and optionally configure router syslog, so that I gain tailored observability only if I want it. *(Traces to: `REQ-016`, `REQ-017`, `REQ-018`, `REQ-019`, `REQ-020`, `REQ-021`, `REQ-022`)*
- **US-005**: As an **AI Agent / CI Automation** caller, I want operational commands to remain non-interactive and accidental headless installer runs to fail fast with guidance, so that automated pipelines never hang. *(Traces to: `REQ-003`, `REQ-NFR-004`, `REQ-ERR-001`)*

---

## 6. Functional Requirements (Normative)

### 6.1 One-Step Initiation & Packaging

- **REQ-001** [MUST]: The Package Distribution MUST publish npm package `island-router-mcp` with a default binary `"island-router-mcp"` executable via a single `npx island-router-mcp` invocation on Node.js `>= 20` that launches the Guided Installer directly with zero prior clone or build commands, while preserving named binaries `island-mcp-server` and `island-axi`.
  - *Rationale*: Fulfils the core one-step installation requirement without colliding with the `island-mcp-server` MCP stdio binary.
  - *Acceptance Criteria*: Given a clean system with Node.js `>= 20` and no local repository checkout, when an operator runs `npx island-router-mcp`, then the Guided Installer starts its interactive welcome flow immediately while `island-mcp-server` and `island-axi` remain independently callable.

- **REQ-002** [MUST]: The Guided Installer MUST default its persistent configuration root to `~/.island-router/` (`devices.json`, `.env`, and `observability/`) and support choosing an alternate directory confined within `os.homedir()` or `process.cwd()`.
  - *Rationale*: Running via `npx` executes from a transient cache directory; storing state in `~/.island-router/` ensures persistence across invocations while satisfying `src/safePath.ts` path confinement.
  - *Acceptance Criteria*: Given a user running `npx island-router-mcp` from `/tmp` or any working directory, when setup completes with default paths, then `~/.island-router/devices.json` and `~/.island-router/.env` exist and `resolveLocalPath()` accepts them without throwing `PathAccessError`.

- **REQ-003** [MUST NOT]: The `island-axi` operational commands and `island-mcp-server` stdio entrypoint MUST NOT trigger interactive wizard prompts under any condition.
  - *Rationale*: Preserves strict AXI and MCP non-interactive agent contracts defined in `AGENTS.md` and `CODING-STANDARDS.md`.
  - *Acceptance Criteria*: Given missing or incomplete configuration, when `island-axi status` or `island-mcp-server` executes, then it returns a structured `AxiError` or MCP error immediately without blocking on `stdin`.

### 6.2 Delightful & Colourful Guided UX

- **REQ-004** [MUST]: The Guided Installer MUST render a branded Island Router ASCII/Unicode welcome banner and apply a cohesive vibrant color palette (ocean teal, sky cyan, warm coral, emerald success, amber warning) across headers, prompts, badges, and dividers when color output is enabled.
  - *Rationale*: Directly satisfies the user requirement for a delightful and colourful installation experience that reinforces product polish.
  - *Acceptance Criteria*: Given a color-capable TTY (`isTTY === true` and `NO_COLOR` unset), when the installer launches and progresses through setup stages, then rendered output contains the branded welcome banner and ANSI color styling for stage headers, active selections, success checkmarks, and warnings.

- **REQ-005** [MUST]: The Guided Installer MUST display explicit stage progress indicators (`Step X of Y`) and animated status spinners during all asynchronous operations exceeding 200 ms (SSH connectivity check, AI client detection, Docker Compose startup, Loki/Grafana health probes, and router syslog push).
  - *Rationale*: Keeps operators oriented during multi-step setup and prevents perceived hangs during network or container operations.
  - *Acceptance Criteria*: Given an interactive TTY session, when any async probe executes, then an active spinner with descriptive label renders until completion and transitions to a distinct pass (`✔`), warn (`▲`), or fail (`✖`) state with elapsed timing.

- **REQ-006** [MUST]: The Guided Installer MUST respect `NO_COLOR` and `FORCE_COLOR` environment variables and degrade gracefully to monochrome text and plain ASCII box-drawing characters on non-UTF-8 locales or terminals narrower than 80 columns.
  - *Rationale*: Ensures colorful delight never compromises accessibility, screen readers, CI logs, or legacy SSH terminals.
  - *Acceptance Criteria*: Given `NO_COLOR=1` or a simulated 60-column non-UTF-8 stream, when the installer renders every stage and summary card, then stdout contains `0` ANSI escape sequences (when `NO_COLOR=1`) and `0` horizontal overflow lines exceeding terminal width.

- **REQ-007** [MUST]: The Guided Installer MUST display a structured colourful completion summary card at the end of setup listing configured router identity and verification status, registered AI clients, Grafana URL and access details (when enabled), and copy-ready next commands.
  - *Rationale*: Gives operators immediate confirmation of everything changed on their machine and clear next steps to start using the tool.
  - *Acceptance Criteria*: Given a completed wizard run, when the final screen renders, then it includes the saved config directory path, router status, list of modified AI host config files, Grafana URL (if enabled), and executable verification commands such as `island-axi status`.

- **REQ-008** [SHOULD]: The Guided Installer SHOULD allow instant cancellation via `Ctrl+C` or `Esc` at every prompt, displaying a polite farewell summary and exiting with POSIX status code `130` without leaving partial state.
  - *Exception Condition*: Once an external side effect such as `docker compose up -d` or a router `write memory` command has already been dispatched, the installer reports that the external action was already initiated rather than silently claiming zero side effects.
  - *Acceptance Criteria*: Given an active prompt at any wizard step, when the operator sends `SIGINT` (`Ctrl+C`), then the process exits with code `130` within `500 ms` and leaves pre-existing files untouched.

### 6.3 Router Onboarding & Credential Security

- **REQ-009** [MUST]: The Guided Installer MUST guide entry of Island Router device ID, host/IP address, SSH port (default `22`), SSH username (default `admin`), and authentication method (`password` with masked input or `key` with private key path), validating IP/host, port (`1`–`65535`), and key path before attempting SSH.
  - *Rationale*: Prevents malformed configurations and catches invalid paths or addresses early using existing `src/core/validate.ts` and `src/safePath.ts` validators.
  - *Acceptance Criteria*: Given invalid input (e.g., port `99999`, malformed IP, or key path outside `os.homedir()`/`process.cwd()`), when the operator submits the prompt, then the installer rejects the value inline with a clear explanation and re-prompts without opening an SSH connection.

- **REQ-010** [MUST]: The Guided Installer MUST execute a live SSH connectivity check against the entered Island Router using `withSession()` and `show version` (parsed via `src/parsers/system.ts`), displaying the detected hostname and firmware version upon success.
  - *Rationale*: Verifies credentials and SSH reachability during onboarding before writing final client configurations.
  - *Acceptance Criteria*: Given reachable router credentials (or mocked `withSession()`), when the connectivity probe succeeds, then the spinner resolves with the router's parsed firmware version and hostname.

- **REQ-011** [MUST]: The Guided Installer MUST persist device metadata to `<configRoot>/devices.json` and sensitive credentials (`ROUTER_PASS` or `ROUTER_KEY`, single-quoted when containing `!`, `@`, `^`, `&`, or whitespace) to `<configRoot>/.env`, enforcing POSIX mode `0600` on `.env`.
  - *Rationale*: Matches `CODING-STANDARDS.md` password-quoting rules and keeps plaintext secrets out of `devices.json`.
  - *Acceptance Criteria*: Given a password `p@ss!w^rd&1`, when the installer writes `~/.island-router/.env`, then the file contains `ROUTER_PASS='p@ss!w^rd&1'`, `devices.json` contains zero password fields, and `fs.statSync(envPath).mode & 0o777 === 0o600` on POSIX systems.

- **REQ-012** [MUST NOT]: The Guided Installer MUST NOT print plaintext router passwords, SSH private key material, or Grafana admin passwords to stdout (outside an explicit one-time credential reveal confirmation), stderr, or log files.
  - *Rationale*: Eliminates accidental credential leakage in terminal recordings, error stack traces, or bug reports.
  - *Acceptance Criteria*: Given an automated test run capturing all stdout, stderr, and written log output with a known sentinel secret `SENTINEL_SECRET_123`, when the full wizard runs including error paths, then `SENTINEL_SECRET_123` never appears in stdout scrollback, stderr, or error traces.

### 6.4 AI Host MCP & Agent CLI Wiring

- **REQ-013** [MUST]: The Guided Installer MUST auto-detect installed AI hosts — Cursor (`~/.cursor/mcp.json`), Claude Desktop (macOS `~/Library/Application Support/Claude/claude_desktop_config.json`, Windows `%APPDATA%\Claude\claude_desktop_config.json`), and Antigravity (`~/.gemini/antigravity/mcp_config.json`) — and present a multi-select prompt to register `island-mcp-server` using each host's exact JSON structure (`mcpServers` wrapper for Cursor/Claude Desktop; top-level server entry for Antigravity).
  - *Rationale*: Eliminates manual path lookup and host-specific JSON syntax errors documented in `README.md`.
  - *Acceptance Criteria*: Given simulated Cursor and Antigravity config directories in a test `HOME`, when the operator selects both hosts, then `~/.cursor/mcp.json` contains `mcpServers["island-router-mcp"]` and `~/.gemini/antigravity/mcp_config.json` contains top-level `"island-router-mcp"` pointing to the resolved inventory path and server entrypoint.

- **REQ-014** [MUST]: The Guided Installer MUST create a timestamped backup file (`<configPath>.bak.<ISO-compact>`) before modifying any pre-existing AI host configuration file and merge the Island Router server entry without altering unrelated entries.
  - *Rationale*: Protects existing user MCP configurations from accidental overwrite or data loss.
  - *Acceptance Criteria*: Given an existing `~/.cursor/mcp.json` containing an unrelated `"github"` MCP server, when the installer adds `"island-router-mcp"`, then a backup copy matching the exact pre-edit bytes exists alongside the file and both `"github"` and `"island-router-mcp"` are present in the updated JSON.

- **REQ-015** [SHOULD]: The Guided Installer SHOULD offer a guided step to configure `island-axi` agent hooks via `installSessionStartHooks()` (from `axi-sdk-js`) and display or execute the companion skill installation (`npx skills add thebdag/island-router-mcp --skill island-axi`).
  - *Exception Condition*: Operators using MCP-only hosts with no local shell agent environment can deselect this step without degrading MCP functionality.
  - *Acceptance Criteria*: Given the operator opts into agent hooks, when the step runs, then `installSessionStartHooks()` executes cleanly and reports installed or up-to-date status.

### 6.5 Optional Grafana Observability Setup

- **REQ-016** [MUST]: The Guided Installer MUST explicitly ask the operator whether to configure Grafana observability, defaulting to skipping Grafana so declining skips all observability prompts and file generation with zero impact on MCP or AXI installation.
  - *Rationale*: Directly satisfies the user mandate that Grafana setup is asked for as an opt-in choice rather than forced.
  - *Acceptance Criteria*: Given an operator who declines the Grafana prompt (or accepts the default "No / Skip"), when the installer completes, then `~/.island-router/observability/` is not created, Docker is not invoked, and router syslog is not mutated.

- **REQ-017** [MUST]: When the operator opts into Grafana observability, the Guided Installer MUST offer a choice between (a) deploying a local Docker Compose observability stack (Loki `3.4.0`, Promtail `3.4.0`, Grafana `11.5.0` with auto-provisioned Loki datasource and starter Island Router dashboard) and (b) connecting to an existing Grafana or syslog receiver host.
  - *Rationale*: Supports both greenfield homelab operators and operators who already run centralized logging infrastructure.
  - *Acceptance Criteria*: Given the operator selects "Yes" on Grafana setup, when the mode prompt renders, then both "Deploy local Docker stack (Loki + Promtail + Grafana)" and "Connect to an existing Grafana / syslog receiver" appear as selectable options and branch to their respective flows.

- **REQ-018** [MUST]: When the operator chooses the local Docker Compose stack, the Guided Installer MUST generate `docker-compose.yml`, `loki-config.yaml`, `promtail-config.yaml`, `grafana/provisioning/datasources/loki.yaml`, and a starter Island Router dashboard JSON under `~/.island-router/observability/`, configure a non-default Grafana admin password (generated or user-entered, never hardcoded `"changeme"`), invoke `docker compose up -d`, and verify Loki (`http://localhost:3100/ready`) and Grafana (`http://localhost:3000/api/health`) within `60` seconds.
  - *Rationale*: Turns `.agent/skills/skill-observability-pipeline/SKILL.md` into a secure, turnkey local deployment with zero manual wiring.
  - *Acceptance Criteria*: Given a working Docker daemon (or mocked Docker runner + HTTP health server), when the local Grafana flow runs, then all five config artifacts exist under `~/.island-router/observability/`, `.env` stores a non-default `GRAFANA_ADMIN_PASSWORD`, `docker compose up -d` succeeds, and both health probes return HTTP `200`.

- **REQ-019** [MUST]: When Grafana observability is enabled and router SSH connectivity is available, the Guided Installer MUST request explicit operator confirmation before configuring syslog forwarding on the Island Router via `configSyslog()` in `src/core/configure.ts` (issuing `syslog server <ip>[:<port>]`, numeric `syslog level <0-7>`, `syslog protocol <udp|tcp>`, `write memory`, and `show syslog` verification from the global prompt without `configure terminal`).
  - *Rationale*: Enforces Island Router write-safety rules from `AGENTS.md` and `CODING-STANDARDS.md` while automating end-to-end log ingestion.
  - *Acceptance Criteria*: Given operator confirmation to push syslog settings to receiver `192.168.2.50:1514` at level `6` (`udp`), when the step executes, then `configSyslog()` is invoked with numeric level `6`, `write memory` persists the change, and verified `show syslog` output is shown; if declined, zero write commands are sent to the router.

- **REQ-020** [MAY]: The Guided Installer MAY allow the operator to customize the syslog receiver port (default `1514` for rootless local Promtail or `514` for external receivers), numeric syslog severity level (`0`–`7`, default `6`), and Loki retention period (default `30d`).
  - *Interoperability Note*: Downstream Loki, Promtail, and `configSyslog()` consumers MUST NOT fail if these advanced prompts are omitted and defaults (`1514`/`514`, level `6`, `30d`) are applied.
  - *Acceptance Criteria*: Given either default selections or custom valid values (e.g., port `5514`, level `4`, retention `14d`), when configs are generated, then `promtail-config.yaml`, `docker-compose.yml`, `loki-config.yaml`, and `configSyslog()` parameters stay mutually consistent.

- **REQ-021** [MUST]: When Grafana observability is enabled, the Guided Installer MUST offer an opt-in toggle to include a `show history` traffic ETL panel group (aligned with `skill-network-traffic-etl`) alongside the default Island Router syslog dashboard panels.
  - *Rationale*: Gives operators who care about per-device bandwidth and site-visit analytics a turnkey starting dashboard without cluttering syslog-only setups.
  - *Acceptance Criteria*: Given the operator enables the traffic ETL panel toggle, when the Grafana dashboard JSON is generated, then it contains the traffic ETL panel group in addition to syslog panels; when declined, only the syslog panels are included.

- **REQ-022** [MUST]: When Grafana observability is enabled, the Guided Installer MUST prompt the operator for any additional events, keywords, or metrics important to them (supporting blank/skip input) and generate matching starter LogQL panels or dashboard annotations in the exported Grafana dashboard JSON.
  - *Rationale*: Tailors the out-of-the-box dashboard to each operator's specific homelab or network priorities (e.g., specific IoT VLANs, WAN failover, or VPN peers).
  - *Acceptance Criteria*: Given an operator entering custom monitoring topics (e.g., `"wireguard drops, guest vlan"`), when the dashboard JSON is generated, then it includes dedicated starter panels or annotations referencing each sanitized topic while skipping this step adds zero empty placeholder panels.

---

## 7. Non-Functional Requirements (Normative)

- **REQ-NFR-001** [MUST] *(Performance & Dependency Footprint)*: The Guided Installer MUST render the welcome banner and first interactive prompt in `<= 1,500 ms` after Node.js process start, while adding `<= 3` direct runtime dependencies and `<= 1 MB` of unpacked dependency footprint to `package.json`.
  - *Acceptance Criteria*: Timing `node build/cli/install.js --help` or startup-to-first-prompt in Vitest/Node completes in `<= 1,500 ms` on standard developer hardware, and `package.json` adds at most 3 lightweight prompt/color packages (e.g., `@clack/prompts` and `picocolors`).

- **REQ-NFR-002** [MUST] *(Idempotency & Safe Re-runs)*: The Guided Installer MUST detect pre-existing `~/.island-router/` configuration on re-execution and present a mode selector (`Update router credentials`, `Add or reconfigure Grafana`, `Re-wire AI clients`, `Fresh reset`) so repeated runs never duplicate entries in `devices.json`, `.env`, or AI host JSON files.
  - *Acceptance Criteria*: Executing the installer twice with identical inputs results in exactly `1` matching device entry in `devices.json`, `1` key per variable in `.env`, and `1` `"island-router-mcp"` block per selected AI host config.

- **REQ-NFR-003** [MUST] *(Security & Filesystem Confinement)*: The Guided Installer MUST validate every user-supplied filesystem path via `resolveLocalPath()` in `src/safePath.ts` and enforce POSIX directory mode `0700` on `~/.island-router/` and file mode `0600` on `~/.island-router/.env`.
  - *Acceptance Criteria*: Attempting path traversal (e.g., `../../etc/passwd`) throws `PathAccessError` before any filesystem read/write; `fs.statSync` verifies `0700` directory and `0600` `.env` modes on Linux/macOS.

- **REQ-NFR-004** [SHOULD] *(Discoverability & Headless Extensibility)*: The Guided Installer SHOULD support non-interactive `--help` and `--version` flags exiting with code `0`, and separate interactive prompt I/O behind an injectable adapter interface so future `--non-interactive` flags can execute the exact same provisioning engine.
  - *Exception Condition*: Full headless flag parity (`--router-ip`, `--grafana`, etc.) is deferred past v1 so long as `--help`, `--version`, and the injectable adapter boundary are in place.
  - *Acceptance Criteria*: Running the installer with `--help` or `--version` without a TTY prints usage/version information and exits `0` within `500 ms`; unit tests drive the full installer workflow via a mocked prompt adapter without spawning a real PTY.

- **REQ-NFR-005** [MUST NOT] *(Zero PostHog / Telemetry Prohibition)*: The published `island-router-mcp` package (Guided Installer, `src/server.ts`, `package.json`, and all generated configurations) MUST NOT contain, import, depend on, prompt for, or transmit any PostHog SDK (`posthog-node`, `src/posthog.ts`, `src/posthogLogs.ts`, and PostHog-only OpenTelemetry log exporter packages), PostHog environment variables (`POSTHOG_PROJECT_TOKEN`, `POSTHOG_HOST`), or third-party analytics telemetry.
  - *Rationale*: Enforces strict local-first privacy across the entire published package, removes PostHog dependencies before npm publication, and eliminates unexpected stderr warnings or outbound analytics calls.
  - *Acceptance Criteria*: Repository-wide search across `src/**`, `package.json`, and generated config artifacts finds `0` PostHog references or dependencies; running `island-router-mcp`, `island-mcp-server`, and `island-axi` emits `0` PostHog stderr warnings and `0` outbound analytics requests.

---

## 8. System Architecture, Interfaces & Testing Seams

### 8.1 Architectural Boundaries & Contracts

```text
npx island-router-mcp  (default bin → build/cli/install.js)
        │
        ▼
src/installer/
├── index.ts              # TTY guard, --help/--version, lifecycle & SIGINT handling
├── ui.ts                 # Banner, ocean/coral palette, NO_COLOR/ASCII fallback, spinners, summary card
├── prompts.ts            # Injectable PromptAdapter interface (@clack/prompts default impl)
├── steps/
│   ├── router.ts         # Device/credential prompts → core/validate.ts + core/session.ts (show version)
│   ├── storage.ts        # Atomic writes for ~/.island-router/devices.json & 0600 .env
│   ├── aiClients.ts      # Auto-detect Cursor / Claude Desktop / Antigravity + timestamped backup + merge
│   ├── axiHooks.ts       # axi-sdk-js installSessionStartHooks() + skill install guidance
│   └── grafana.ts        # Optional Grafana choice → Docker Compose stack OR existing receiver + custom panels + core/configure.ts configSyslog()
└── templates/
    └── observability.ts  # Parameterized docker-compose.yml, loki-config.yaml, promtail-config.yaml, customizable dashboard JSON
```

Key integration invariants with existing repository modules:
1. **Shared Validation & SSH**: `steps/router.ts` reuses `validateIp()` / `validateSafe()` (`src/core/validate.ts`), `resolveLocalPath()` (`src/safePath.ts`), `withSession()` (`src/core/session.ts`), and `parseVersion()` (`src/parsers/system.ts`).
2. **Shared Syslog Mutation**: `steps/grafana.ts` reuses `configSyslog()` (`src/core/configure.ts`) rather than duplicating raw SSH commands — guaranteeing global-prompt execution, numeric `0`–`7` severity levels, `write memory`, and `show syslog` verification.
3. **Default Inventory Resolution**: `src/devices.ts` (`resolveInventoryPath`) SHOULD fall back to `~/.island-router/devices.json` when `ISLAND_DEVICE_INVENTORY` is unset and `./devices.json` does not exist in `process.cwd()`, ensuring seamless `island-axi` execution from any working directory after one-step installation.
4. **Zero PostHog Presence**: Remove `src/posthog.ts`, `src/posthogLogs.ts`, PostHog calls in `src/server.ts`, and `posthog-node` / PostHog-only `@opentelemetry/*` dependencies from `package.json` so zero PostHog code or telemetry ships in `island-router-mcp`.

### 8.2 Verification Seams
- **Prompt & Workflow Seam (`src/installer/prompts.ts`)**: All interactive workflows accept an injected `PromptAdapter`, `ExecAdapter` (for Docker commands), `FetchAdapter` (for Loki/Grafana health probes), and `RouterAdapter` (wrapping `withSession` / `configSyslog`), enabling fast, deterministic Vitest integration tests without live routers or Docker daemons.
- **Filesystem Seam (`HOME` / `configRoot` injection)**: Tests run against isolated `fs.mkdtempSync()` directories to verify atomic writes, `0600`/`0700` modes, backup creation, malformed-JSON resilience, and idempotent re-runs.
- **Terminal Rendering Seam (`src/installer/ui.ts`)**: Pure formatting functions tested under `{ isColor: true, isUnicode: true, columns: 100 }`, `{ isColor: false, isUnicode: false, columns: 60 }`, and `NO_COLOR=1`.
- **Packaging Seam**: `npm pack` + isolated temp-directory `npx` execution smoke test verifying bin permissions, ESM resolution, and Node.js 20+ startup latency.

---

## 9. Edge Cases, Failure Modes & Recovery

- **REQ-ERR-001** [MUST]: When the Guided Installer is invoked without an interactive TTY (`!process.stdin.isTTY || !process.stdout.isTTY`) and without `--help` or `--version`, the Guided Installer MUST abort within `500 ms` with exit code `2` and print actionable manual environment/config setup instructions to stderr.
  - *Acceptance Criteria*: Given piped stdin (`echo "" | node build/cli/install.js`), when the process runs, then it exits with code `2` in `<= 500 ms` and prints instructions referencing `ISLAND_DEVICE_INVENTORY`, `ROUTER_IP`, and `ROUTER_PASS`.

- **REQ-ERR-002** [MUST]: When the live SSH connectivity check fails due to connection timeout, authentication rejection, or Island Router's 60-second SSH rate limit, the Guided Installer MUST present targeted recovery guidance (explicitly mentioning password quoting and the 60-second rate-limit cooldown on auth errors) and let the operator choose to retry, re-enter credentials, or save configuration with an unverified warning.
  - *Acceptance Criteria*: Given a mocked `withSession()` rejecting with an authentication error, when the router step handles the error, then the output surfaces the 60-second rate-limit notice and allows saving `~/.island-router/devices.json` without crashing if the operator chooses "Save anyway".

- **REQ-ERR-003** [MUST]: When the operator selects local Docker Grafana setup but `docker` or `docker compose` is unavailable or the Docker daemon is not running, the Guided Installer MUST degrade gracefully by writing all observability manifests under `~/.island-router/observability/`, reporting the exact Docker check failure, and printing copy-ready `cd ~/.island-router/observability && docker compose up -d` commands.
  - *Acceptance Criteria*: Given a mocked `ExecAdapter` returning `ENOENT` or daemon-unavailable for `docker info`, when the local Grafana flow runs, then all 5 observability files are created cleanly, exit status remains `0`, and the summary card flags Grafana as "Scaffolded (Docker not running)" with startup instructions.

- **REQ-ERR-004** [MUST]: When a selected AI host's existing MCP configuration file contains malformed JSON, the Guided Installer MUST leave that file unmodified, display the parse error and exact file path, continue configuring any other selected hosts, and print a copy-ready JSON snippet for manual repair.
  - *Acceptance Criteria*: Given `~/.cursor/mcp.json` containing `{ invalid json` and a valid `~/.gemini/antigravity/mcp_config.json`, when both are selected, then `~/.cursor/mcp.json` bytes remain unchanged, Antigravity updates cleanly, and stdout prints the Cursor manual snippet.

- **REQ-ERR-005** [MUST]: The Guided Installer MUST write `devices.json`, `.env`, and AI host MCP JSON files using atomic temporary-file creation in the target directory followed by `fs.renameSync()` so mid-write crashes or `SIGINT` interruptions never leave truncated files.
  - *Acceptance Criteria*: Given a simulated write failure mid-stream, when a config update aborts, then the pre-existing target file retains its complete prior content and zero orphaned `.tmp` files remain on normal completion.

---

## 10. Rollout, Migration & Verification Matrix

### 10.1 Rollout & Backward Compatibility
1. **Zero Breaking Changes**: Existing users running from a git clone with `./devices.json` and `./.env` continue working identically; `resolveInventoryPath()` checks `ISLAND_DEVICE_INVENTORY`, then `./devices.json`, and falls back to `~/.island-router/devices.json`.
2. **Package Publication Prep**: Rename `package.json` `"name"` from `"island-mcp-server"` to `"island-router-mcp"`, remove `"private": true`, remove `posthog-node` and PostHog-only `@opentelemetry/*` dependencies along with `src/posthog.ts` and `src/posthogLogs.ts`, register `"island-router-mcp": "./build/cli/install.js"` alongside `"island-mcp-server"` and `"island-axi"` in `bin`, include `build/` and `skills/` in `files`, and verify via `npm pack --dry-run` that secrets (`devices.json`, `.env`) are excluded from the tarball.
3. **Phased Release**:
   - *Phase 1*: Implement `src/installer/`, unit/integration tests, and `devices.ts` fallback; verify locally via `npm pack` + `npx`.
   - *Phase 2*: Publish `0.6.0` (or `1.0.0`) to npm registry and update `README.md`, `CHANGELOG.md`, `REPOMAP.md`, `CODING-STANDARDS.md`, and `.agent/skills/island-axi/SKILL.md` (mirrored to `skills/island-axi/SKILL.md`).
4. **Rollback**: Because the installer writes backups of AI host configs and isolates all new files under `~/.island-router/`, operators can revert by restoring `<config>.bak.<timestamp>` and deleting `~/.island-router/`.

### 10.2 Requirement Traceability Matrix

| Requirement ID | Normative Level | User Story / Goal | Verification Seam / Test Gate |
| :--- | :--- | :--- | :--- |
| `REQ-001` | `MUST` | `US-001`, `G-001` | `npm pack` + isolated `npx` smoke test on Node 20+ |
| `REQ-002` | `MUST` | `US-001`, `G-001` | Temp `HOME` storage test + `safePath.ts` assertion |
| `REQ-003` | `MUST NOT` | `US-005`, `G-002` | Non-TTY `island-axi` & `server.ts` negative test |
| `REQ-004` | `MUST` | `US-002`, `G-003` | `ui.ts` ANSI color & banner snapshot test |
| `REQ-005` | `MUST` | `US-002`, `G-003` | `ui.ts` step counter & spinner lifecycle test |
| `REQ-006` | `MUST` | `US-002`, `G-003` | `NO_COLOR=1`, non-UTF-8, and 60-col width tests |
| `REQ-007` | `MUST` | `US-002`, `G-003` | Completion summary card snapshot test (with & without Grafana) |
| `REQ-008` | `SHOULD` | `US-002`, `G-002` | `SIGINT` / cancel symbol handling test (exit `130`) |
| `REQ-009` | `MUST` | `US-003`, `G-002` | `steps/router.ts` inline validation unit tests |
| `REQ-010` | `MUST` | `US-003`, `G-002` | Mocked `withSession()` + `parseVersion()` integration test |
| `REQ-011` | `MUST` | `US-003`, `G-002` | `.env` quoting (`!@^&`), `devices.json` schema, and `0600` mode test |
| `REQ-012` | `MUST NOT` | `US-003`, `G-002` | Sentinel secret scan across stdout, stderr, logs, and telemetry |
| `REQ-013` | `MUST` | `US-003`, `G-001` | `steps/aiClients.ts` Cursor, Claude Desktop, Antigravity schema tests |
| `REQ-014` | `MUST` | `US-003`, `G-002` | Pre-existing MCP config backup & non-destructive merge test |
| `REQ-015` | `SHOULD` | `US-003`, `G-001` | Mocked `installSessionStartHooks()` unit test |
| `REQ-016` | `MUST` | `US-004`, `G-004` | Grafana opt-out path test (zero files, zero Docker/SSH writes) |
| `REQ-017` | `MUST` | `US-004`, `G-004` | Grafana mode branching test (Local Docker vs. Existing Receiver) |
| `REQ-018` | `MUST` | `US-004`, `G-004` | Manifest generation, non-default password, Docker & health-probe test |
| `REQ-019` | `MUST` | `US-004`, `G-004` | Confirmation gate + mocked `configSyslog()` call verification |
| `REQ-020` | `MAY` | `US-004`, `G-004` | Default vs. custom port/severity/retention consistency test |
| `REQ-021` | `MUST` | `US-004`, `G-004` | Opt-in `show history` traffic ETL dashboard panel toggle test |
| `REQ-022` | `MUST` | `US-004`, `G-004` | Custom operator monitoring priorities panel/annotation generation test |
| `REQ-NFR-001` | `MUST` | `US-001`, `G-001` | Startup latency benchmark (`<= 1,500 ms`) & `package.json` dep audit |
| `REQ-NFR-002` | `MUST` | `US-003`, `G-002` | Idempotent double-run replay test |
| `REQ-NFR-003` | `MUST` | `US-003`, `G-002` | Path traversal rejection & `0700`/`0600` POSIX permission test |
| `REQ-NFR-004` | `SHOULD` | `US-005`, `G-002` | Non-TTY `--help`/`--version` exit `0` & mocked adapter test |
| `REQ-NFR-005` | `MUST NOT` | `US-001`, `G-002` | Static zero-PostHog import guard & zero-telemetry runtime test |
| `REQ-ERR-001` | `MUST` | `US-005`, `G-002` | Piped non-TTY fast-fail test (exit `2`, `<= 500 ms`) |
| `REQ-ERR-002` | `MUST` | `US-003`, `G-002` | Mocked SSH timeout & auth rate-limit recovery flow test |
| `REQ-ERR-003` | `MUST` | `US-004`, `G-004` | Missing Docker / stopped daemon graceful scaffold fallback test |
| `REQ-ERR-004` | `MUST` | `US-003`, `G-002` | Malformed MCP JSON preservation & snippet output test |
| `REQ-ERR-005` | `MUST` | `US-003`, `G-002` | Atomic temp-file + rename fault-injection test |

---

## 11. Assumptions, Risks & Open Questions

### 11.1 Assumptions
- **ASM-001**: The unscoped npm package name `island-router-mcp` is available on the public npm registry so `npx island-router-mcp` maps directly to the default installer binary while keeping `island-mcp-server` and `island-axi` as separate named binaries.
- **ASM-002**: When running the local Docker Grafana stack, the operator's host machine is reachable from the Island Router over the LAN (using the host's detected LAN IPv4 address rather than `127.0.0.1`) so router syslog packets reach Promtail on UDP/TCP port `1514`.
- **ASM-003**: `@clack/prompts` and `picocolors` (or zero-dependency equivalents) meet the visual quality bar and the `<= 1 MB` dependency footprint budget on Node.js 20+.

### 11.2 Risks & Mitigations
- **RSK-001** *(Severity: Low)*: **npm registry name contention for `island-router-mcp`** — If `island-router-mcp` is already claimed on npm prior to first publish, publishing will fail until a scoped name is chosen. — *Mitigation*: Verify availability with `npm view island-router-mcp` before release; fall back to `@thebdag/island-router-mcp` if claimed.
- **RSK-002** *(Severity: Medium)*: **Island Router 60-second SSH rate limit during setup** — Repeated typos during interactive password entry can lock out SSH for ~60 seconds. — *Mitigation*: `REQ-ERR-002` detects authentication failures, explains the cooldown explicitly, warns about special-character passwords, and allows saving configuration without hammering SSH.
- **RSK-003** *(Severity: Medium)*: **Docker LAN reachability & port 514 vs. 1514 confusion** — Local Promtail listens on rootless port `1514`, whereas operators accustomed to standard syslog expect port `514`, and host firewalls may drop incoming UDP `1514`. — *Mitigation*: Automatically suggest the host's primary non-loopback LAN IPv4 address, clearly display the `1514` port binding in the summary card, and pass `port: 1514` explicitly to `configSyslog()`.
- **RSK-004** *(Severity: Low)*: **Cross-platform file permission semantics on Windows** — POSIX `chmod 0600` is a no-op on native Windows NTFS. — *Mitigation*: Apply `chmod` on POSIX platforms and document Windows user-profile ACL inheritance without throwing errors on `win32`.

### 11.3 Open Questions
None — all open questions were resolved on `2026-12-01`:
- **OQ-001** *(Resolved)*: Public npm package name standardized to `island-router-mcp` (`REQ-001`).
- **OQ-002** *(Resolved)*: Grafana setup includes an opt-in `show history` traffic ETL panel group (`REQ-021`) and asks the operator for additional monitoring priorities (`REQ-022`).
- **OQ-003** *(Resolved)*: Zero PostHog code, dependencies, prompts, warnings, or telemetry may be present anywhere in the published package (`REQ-NFR-005`).
