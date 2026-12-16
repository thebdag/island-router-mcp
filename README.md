# island-router-mcp

[![CI](https://github.com/thebdag/island-router-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/thebdag/island-router-mcp/actions/workflows/ci.yml)
[![CodeQL](https://github.com/thebdag/island-router-mcp/actions/workflows/codeql.yml/badge.svg)](https://github.com/thebdag/island-router-mcp/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/thebdag/island-router-mcp/badge)](https://scorecard.dev/viewer/?uri=github.com/thebdag/island-router-mcp)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/17418/badge)](https://www.bestpractices.dev/projects/17418)
[![npm version](https://img.shields.io/npm/v/island-router-mcp)](https://www.npmjs.com/package/island-router-mcp)
[![Node >=22](https://img.shields.io/node/v/island-router-mcp)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Unofficial agent tooling for [Island Router](https://docs.islandrouter.com/) (firmware 2.3.2–4.1). Not affiliated with PERFTECH, INC.

Three surfaces share a single core (`src/core/`):

- **island-axi** — primary agent CLI. Token-efficient TOON output, contextual help, `--confirm` on writes.
- **MCP** — four progressive meta-tools (`island_list_devices`, `island_actions`, `island_query`, `island_configure`) for MCP-only hosts.
- **Google ADK Workflows** — optional autonomous fleet-audit and pre-flight firmware upgrade agents with Human-in-the-Loop confirmation gates.

Agents: start at [`AGENTS.md`](AGENTS.md).

## Architecture

```mermaid
flowchart TD
    AXI["island-axi CLI (TOON)"] --> CORE
    MCP["MCP Server (4 meta-tools)"] --> CORE
    ADK["Google ADK Workflows"] --> CORE

    CORE["src/core/ (Query · Configure · Fleet Audit · Firmware Snapshot)"]
    CORE --> SSH["islandSsh (Interactive SSH + Host-Key Verification)"]
    CORE --> ALLOW["allowedCommands (Read-Only show Allowlist)"]
    CORE --> PARSE["parsers (Structured CLI → Typed Data)"]

    SSH --> ROUTER["Island Router (SSH)"]
    ALLOW --> ROUTER
    PARSE --> ROUTER
```

## Start

**Requirements**
Node.js 22+. 
SSH to the router (password or key).
The router's SSH host key trusted on this computer. If it is not, the installer shows the key's fingerprint and offers to trust and pin it in `devices.json` (asked separately, default No; only say yes on your own network). You can also run `ssh admin@<router-ip>` once and accept it.

### One-step guided installer (recommended)

```bash
npx island-router-mcp
```

The guided installer validates your Island Router SSH connection (`show version`), saves `~/.island-router/devices.json`, stores the router password in your OS keychain (macOS Keychain, Windows Credential Manager, or Linux Secret Service; falls back to a `0600` `~/.island-router/.env` when no keychain is available), wires Cursor / Claude Desktop / Antigravity MCP configs with automatic timestamped backups and registers Claude Code through `claude mcp add-json`, installs `island-axi` SessionStart hooks when island-axi is installed globally (under npx it prints the two commands to run), and optionally sets up a local Docker Grafana/Loki/Promtail observability stack (or connects to an existing receiver) with customizable `show history` traffic ETL and custom monitoring panels. A custom config directory must be inside your home folder; for terminal use, export ISLAND_DEVICE_INVENTORY=<dir>/devices.json.

Published npm binaries:

| Binary | Role | Example |
| --- | --- | --- |
| `island-router-mcp` | Guided interactive setup wizard (default `npx` bin) | `npx island-router-mcp` |
| `island-axi` | Non-interactive agent CLI (TOON output) | `npx -y -p island-router-mcp island-axi status` |
| `island-mcp-server` | Non-interactive MCP stdio server | `npx -y -p island-router-mcp island-mcp-server` |

### Manual / from source

```bash
git clone https://github.com/thebdag/island-router-mcp.git
cd island-router-mcp
npm install
npm run build
npm run setup     # or: cp devices.example.json devices.json
```

Put the router address and credentials in `devices.json`, or export them:

```bash
export ROUTER_IP='192.168.2.1'
export ROUTER_PASS='your-router-password'   # quote if it contains ! @ ^ &
# or: export ROUTER_KEY='-----BEGIN OPENSSH PRIVATE KEY-----...'
```

```bash
node build/cli/island-axi.js            # inventory + next steps
node build/cli/island-axi.js status
node build/cli/island-axi.js neighbors --device island-edge-1
npm start                               # MCP server on stdio
```

`devices.json` is gitignored.

```json
[
  {
    "id": "island-edge-1",
    "host": "192.168.2.1",
    "port": 22,
    "username": "admin",
    "authMethod": "password",
    "description": "Primary Island Router"
  }
]
```

`"authMethod": "key"` uses `privateKeyPath`.

**Read-only login (recommended).** Add `"readOnlyLogin": { "username": "user", "authMethod": "password" }` to a device and every read (`island_query`, `island-axi` reads, audits, firmware snapshots) logs in as Island's read-only `user` account instead of `admin`. A read then cannot change the router even if something goes wrong. Writes still use the `admin` login. Set the `user` password once as admin (`password user <new-password>`); setup asks for it and saves it in the OS keychain as its own entry. If the read-only login may not run a command, the read fails and says so; remove `readOnlyLogin` to read as admin again.

| Variable | Purpose | Default |
| --- | --- | --- |
| `ISLAND_DEVICE_INVENTORY` | Path to `devices.json` | `./devices.json`, then `~/.island-router/devices.json` |
| `ROUTER_IP` | Fallback host (`ROUTER_HOST` is the legacy alias) | `192.168.2.1` |
| `ROUTER_PASS` | Password override (beats the OS keychain) | — |
| `ISLAND_KEYCHAIN` | Set to `off` to skip the OS keychain and keep the password in `.env` | on |
| `ROUTER_KEY` | Fallback private key text | — |
| `ROUTER_READ_PASS` | Password for the read-only login (beats its keychain entry; never falls back to the admin password). With no `devices.json`, setting it turns the read-only login on | — |
| `ROUTER_READ_USER` | Read-only login username when there is no `devices.json` (turns the read-only login on) | `user` |
| `ROUTER_READ_KEY` | Private key text for a read-only login with `"authMethod": "key"` | — |
| `ROUTER_PORT` | Fallback SSH port | `22` |
| `ROUTER_USER` | Fallback username | `admin` |
| `ISLAND_DEVICE_ID` | Fallback device id | `island-default` |
| `ROUTER_KNOWN_HOSTS` | Custom SSH `known_hosts` path for host-key verification | `~/.ssh/known_hosts` |
| `ISLAND_SSH_INSECURE_HOST_KEY` | Set `true` to skip SSH host-key verification (isolated lab only) | `false` |
| `ISLAND_READ_ONLY` | Set `true` (or `1`) to refuse every configure action on MCP, `island-axi`, the ADK agents, and the setup wizard's syslog push before any SSH connection | off |
| `ISLAND_AUDIT_LOG` | File (inside your working or home directory) that receives one JSON line per write attempt; unset writes `[island-audit] {...}` lines to stderr | stderr |
| `ISLAND_AUDIT_ACTOR` | Optional label recorded as `actor.label` in each audit line (for example your name or a ticket); trimmed, redacted, max 64 characters | — |
| `ISLAND_SSH_POOL` | Set `off` to stop the MCP server from reusing idle SSH sessions (30 s idle timeout). `island-axi` never pools | on (MCP server) |
| `ISLAND_LOCK_DIR` | Folder for the per-router lock files that make the MCP server, `island-axi`, agents and setup take turns on a router (must be under the working or home directory) | `~/.island-router/locks` |

`ROUTER_IP` wins over `ROUTER_HOST`. Set a password or a key.

`devices.json` is checked when loaded: each entry needs a unique `id`, `host`, `username`, and `authMethod` (`password` or `key`); `port` defaults to `22`. A file with broken JSON or a bad entry is an error that names the file and the problem; only a missing file falls back to the `ROUTER_*` variables. The MCP server re-reads `devices.json` when it changes, so edits apply without a restart.

## MCP

Tools: `island_list_devices`, `island_actions`, `island_query`, `island_configure`.

`island_actions` lists actions. Pass `action=<name>` for the schema and example. Reads go through `island_query`. Writes go through `island_configure` and require `confirmation_phrase` set to `apply_change`.

Cursor (`~/.cursor/mcp.json`) and Claude Desktop use a `mcpServers` wrapper. Antigravity (`~/.gemini/antigravity/mcp_config.json`) takes the server entry at the top level.

```json
{
  "mcpServers": {
    "island-router-mcp": {
      "command": "node",
      "args": ["/absolute/path/to/island-router-mcp/build/server.js"],
      "env": {
        "ISLAND_DEVICE_INVENTORY": "/absolute/path/to/island-router-mcp/devices.json"
      }
    }
  }
}
```

Keep secrets out of MCP client JSON configs. The server finds the router password automatically: first `ROUTER_PASS` (shell or `./.env` / `~/.island-router/.env`), then the OS keychain entry the installer saved. On macOS, the first connection may show a one-time Keychain prompt; choose **Always Allow**.

Claude Desktop paths: `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS), `%APPDATA%\Claude\claude_desktop_config.json` (Windows).

Claude Code is registered at user scope (available in every project) with its own CLI, not by editing `~/.claude.json`. To add it by hand:

```bash
claude mcp add-json --scope user island-router-mcp \
  '{"type":"stdio","command":"npx","args":["-y","-p","island-router-mcp","island-mcp-server"],"env":{"ISLAND_DEVICE_INVENTORY":"/home/you/.island-router/devices.json"}}'
```

**Query:** `status`, `interfaces`, `neighbors`, `routes`, `logs`, `config`, `config_diff`, `vpns`, `dhcp_reservations`, `speedtest`, `history`, `ntp`, `dns_redirects`, `command`, `ping`, `vlans`, `subscribers`, `audit`, `firmware_snapshot`.

**Configure:** `add_dhcp`, `remove_dhcp`, `set_syslog`, `remove_syslog`, `set_hostname`, `set_auto_update`, `update`, `clear_update`, `set_led`, `set_timezone`, `set_ntp`, `add_dns_redirect`, `remove_dns_redirect`, `create_vlan`, `delete_vlan`.

### What it cannot do

- **Island users, groups, filters, schedules, pauses and notifications, or device names.** These live only in the Island app. The router's SSH command line has no commands for them, so neither the MCP server nor `island-axi` can create or change them.
- **Settings outside the configure actions above.** For example: port forwarding, firewall, VPN peers and VPN server, dynamic DNS, IPv6, addresses or DHCP on existing interfaces (only VLANs it creates), router passwords and SSH keys, backup, restore and `rollback`, reboot (`reload`), packages, history export setup, and factory reset. Use the Island app or a direct SSH session as `admin`.
- **Any router command.** `command` runs only the allowlisted `show` commands in [`src/allowedCommands.ts`](src/allowedCommands.ts). It refuses config commands such as `write network` or `history ...`.
- **A change without saving it.** Every configure action except `update` and `clear_update` runs `write memory` as soon as it succeeds. There is no "try it, then save" step.
- **Writes with the read-only `user` login.** Configure actions always use the `admin` login; `readOnlyLogin` only changes how reads log in.
- **Work on a schedule.** Audits, drift checks and config pulls run only when you or an agent call them. Use cron or CI to schedule them.
- **First-time router access.** The SSH password must be set in the Island app before the server can connect. After failed logins the router refuses SSH for 60 seconds.
- **Older syslog format in the local Grafana stack.** Its Promtail receiver reads RFC 5424 syslog. Messages in the older RFC 3164 format are dropped.

Syslog `level` is a number 0–7. Config runs from the global prompt (`end` leaves interface context only) and is saved with `write memory`.

Tool errors come back with `isError: true` and a JSON body (`error`, plus `help` or the action schema). To run the server for monitoring only, add `"ISLAND_READ_ONLY": "true"` to its `env`; `island_configure` then refuses every call and says so in its description.

## Safety

- **SSH host-key verification:** Verified against `~/.ssh/known_hosts`, `ROUTER_KNOWN_HOSTS`, or per-device `hostKeyFingerprint` by default (explicit opt-in `ISLAND_SSH_INSECURE_HOST_KEY=true` for isolated lab setups).
- **Allowlisted reads & validated writes:** Reads run allowlisted `show` commands (`src/allowedCommands.ts`); writes validate MAC, IP, hostname, and control characters before SSH and require explicit confirmation (`--confirm`, `confirmation_phrase: "apply_change"`, or ADK HITL).
- **No partial saves:** Each config command's reply is checked for router errors (`% Unknown command`, `Invalid input`, `Error:` …). On an error the action stops and `write memory` is skipped, so startup-config is never overwritten with a failed or half-applied change. A failed `create_vlan` also leaves interface context with `end`, or closes the session.
- **Honest results:** After saving, each change is read back where the router shows it. `applied` / `configured` / `removed` / `deleted` / `updated` / `cleared` is `true` (saved without an error), `false` (a removal the router still lists, or no update to install) or `null` (not confirmed); `verified` is the read-back result. A saved change that could not be read back is `true` with a `warning`. When `warning` is present, check the router before you retry. A router reply the tool does not know appears in `unexpected_replies`.
- **Read-only mode and audit trail:** `ISLAND_READ_ONLY=true` blocks all writes. Every write attempt (done, unconfirmed, failed, or refused) is logged as one JSON line with secrets redacted, to stderr or `ISLAND_AUDIT_LOG`. Each line says who: `actor` (computer account, machine, process id, MCP client name, optional `ISLAND_AUDIT_ACTOR` label) and `router_user` (the router login used).
- **Least-privilege reads:** with `readOnlyLogin` set, reads log in as the router's read-only account, so only writes hold the `admin` login.
- **One change at a time per router:** Calls to the same router are queued, so two writes can never interleave or race on `write memory`.
- **Local-first isolation:** The router password lives in the OS keychain (or a `0600` `~/.island-router/.env` when no keychain exists) and is never written to `devices.json`, MCP client configs, or stdout/stderr; optional Grafana credentials live in `observability/.env`, local Loki/Grafana ports bind to loopback (`127.0.0.1`), and the package ships with zero third-party telemetry.

See [`SECURITY.md`](SECURITY.md) for the full threat model and private vulnerability reporting process.

## Agents (optional)

`island-agent` runs the Google ADK workflows: a fleet audit (compliance and config drift against a golden baseline) and a firmware preflight (snapshot, runbook, post-upgrade diff). They need the optional package `@google/adk`, which a plain install leaves out:

```bash
npm install -g island-router-mcp @google/adk
island-agent fleet-audit --demo-healthy            # offline demo
island-agent fleet-audit --live --baseline-file golden.cfg
island-agent firmware-preflight --live --device island-main
```

From a source checkout: `npm run build && npm run agent -- fleet-audit --demo-drift`. Without `@google/adk`, `island-agent` prints these install steps instead of crashing. Agent writes go through the same confirmation, read-only mode, lock and audit log as every other surface.

**Privacy:** planning runs on your computer by default, and no router data goes to a model, even if a Gemini API key is set for another tool. To plan with Google's Gemini API (model `gemini-2.5-flash`) instead, add `--use-llm` and set `GOOGLE_GENAI_API_KEY`, `GOOGLE_API_KEY` or `GEMINI_API_KEY` in the environment:

```bash
island-agent firmware-preflight --live --device island-main --use-llm
```

With `--use-llm`, this data goes to Google, unredacted:

| Command | Sent |
| --- | --- |
| `fleet-audit` | When a router fails a check: the audit report for every router (id, address, firmware, checks, config drift lines). Nothing when all pass. |
| `firmware-preflight` | Always: the full snapshot (version and serial number, running-config, interfaces, routes, neighbors, VPN peers, DHCP reservations, NTP). |
| Both, if the model asks | The device list (id, address, username; never passwords) and the result of any read-only query, such as logs or the full config. |

A notice on stderr names the model before anything is sent. Without a key, `--use-llm` exits with code 2 before any router is read. The model cannot change a router from this command: a write it asks for is only reported as `awaiting_confirmation`.

## Skills

`.agent/skills/` (mirrored at `.agents/skills/`):

| Skill | Use |
| --- | --- |
| `island-axi` | CLI usage, hooks, configure safety |
| `axi` | AXI design principles ([axi.md](https://axi.md/)) |
| `island-router-cli` | Firmware 2.3.2–4.1 CLI reference |
| `skill-observability-pipeline` | Syslog to Grafana |
| `skill-network-fleet` | Drift, compliance, backups |
| `skill-firmware-differ` | Upgrade planning |
| `skill-network-traffic-etl` | `show history` into analytics |

## When something fails

| What you see | What to do |
| --- | --- |
| Auth fails, then keeps failing | The router rate-limits SSH. Wait about a minute. |
| Password with `!`, `^`, or `&` is rejected | Quote it: `ROUTER_PASS='p@ss!w0rd'` |
| Output stalls on `--More--` | The server sends `terminal length 0`. Scripts should too. |
| `exec` returns nothing | The CLI is stateful. Use an interactive shell. |
| `Unknown device_id` | Match `devices.json`, or set `ISLAND_DEVICE_ID`. |
| Syslog level rejected | Send `0`–`7`, not `info`. |
| `Invalid device inventory '…devices.json'` / `CONFIG_ERROR` | Fix the listed entries (see `devices.example.json`) or delete the file to use `ROUTER_*` variables. |
| `Router rejected '…'` / `ROUTER_REJECTED` | The router refused a command. Nothing was saved; check the values and retry. |
| `Router refused '<show command>'` / `ROUTER_REJECTED` / `router_refused` | The router refused a read. `"<word>" is unknown` means it does not know that word: check the command first. Otherwise, if the device has `readOnlyLogin`, that login may not be allowed to run it; remove `readOnlyLogin` to read as admin. |
| `island-agent needs the optional package @google/adk` | Install it next to this package: `npm install -g island-router-mcp @google/adk`. |
| `Read-only mode is on` / `READ_ONLY` | `ISLAND_READ_ONLY` is set for this server or shell. Unset it to allow writes. |
| `Router … is busy` / `ROUTER_BUSY` | Another Island program (MCP server, `island-axi`, agent, or setup) is using that router. Calls wait up to 60 s, then give up; nothing was sent. Retry when it finishes. If none is running, delete the lock file named in the message. |

### Testing against a real router

`npm test` never contacts a router. To check this build against yours, run the opt-in live suite on a computer that can reach it:

```bash
ISLAND_LIVE_TEST=1 npm run test:live                            # first device in devices.json
ISLAND_LIVE_TEST=1 ISLAND_LIVE_DEVICE=island-main npm run test:live
```

It is read-only: it forces `ISLAND_READ_ONLY` on and sends only `show` commands. It checks login and prompt detection, output cleaning, long output, error detection, the read queries, session reuse, and that two programs take turns on the router. If the device has `readOnlyLogin`, it also logs in with it and lists the allowed `show` commands that login may not run (command names only). It uses your saved passwords (OS keychain, `ROUTER_PASS`, `ROUTER_READ_PASS`) and never prints router output.

## Roadmap

- **Firmware coverage:** Track new Island Router firmware 4.x+ CLI additions across `src/parsers/` and `src/core/`.
- **Fleet & observability:** Expand multi-router compliance/drift baselines, scheduled backups, and Grafana/Loki traffic ETL panels.
- **Supply-chain & quality:** Maintain ≥ 80% automated statement coverage, signed git tags + SLSA/Sigstore immutable releases, and OpenSSF Best Practices Silver/Gold alignment.

See [`GOVERNANCE.md`](GOVERNANCE.md), [`CONTRIBUTING.md`](CONTRIBUTING.md), and [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) to get involved.

## License

MIT. Independent community tool. Test config changes on a lab network first.
