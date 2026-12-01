# island-router-mcp

Unofficial agent tooling for [Island Router](https://docs.islandrouter.com/) (firmware 2.3.2–4.1). Not affiliated with PERFTECH, INC.

Two surfaces share `src/core/`:

- **island-axi** — agent CLI. TOON output, contextual help, `--confirm` on writes.
- **MCP** — four tools for hosts that only speak MCP.

Agents: start at [`AGENTS.md`](AGENTS.md).

## Start

Node.js 22+. SSH to the router (password or key).

### One-step guided installer (recommended)

```bash
npx island-router-mcp
```

The guided installer validates your Island Router SSH connection (`show version`), saves `~/.island-router/devices.json` and `0600` `~/.island-router/.env` (safely quoting special-character passwords), wires Cursor / Claude Desktop / Antigravity MCP configs with automatic timestamped backups, installs `island-axi` SessionStart hooks, and optionally sets up a local Docker Grafana/Loki/Promtail observability stack (or connects to an existing receiver) with customizable `show history` traffic ETL and custom monitoring panels.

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

| Variable | Purpose | Default |
| --- | --- | --- |
| `ISLAND_DEVICE_INVENTORY` | Path to `devices.json` | `./devices.json`, then `~/.island-router/devices.json` |
| `ROUTER_IP` | Fallback host (`ROUTER_HOST` is the legacy alias) | `192.168.2.1` |
| `ROUTER_PASS` | Fallback password | — |
| `ROUTER_KEY` | Fallback private key text | — |
| `ROUTER_PORT` | Fallback SSH port | `22` |
| `ROUTER_USER` | Fallback username | `admin` |
| `ISLAND_DEVICE_ID` | Fallback device id | `island-default` |

`ROUTER_IP` wins over `ROUTER_HOST`. Set a password or a key.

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
        "ISLAND_DEVICE_INVENTORY": "/absolute/path/to/island-router-mcp/devices.json",
        "ROUTER_IP": "192.168.2.1",
        "ROUTER_PASS": "your-router-password"
      }
    }
  }
}
```

Claude Desktop paths: `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS), `%APPDATA%\Claude\claude_desktop_config.json` (Windows).

**Query:** `status`, `interfaces`, `neighbors`, `routes`, `logs`, `config`, `config_diff`, `vpns`, `dhcp_reservations`, `speedtest`, `history`, `ntp`, `dns_redirects`, `command`, `ping`, `vlans`, `subscribers`, `audit`, `firmware_snapshot`.

**Configure:** `add_dhcp`, `remove_dhcp`, `set_syslog`, `remove_syslog`, `set_hostname`, `set_auto_update`, `update`, `clear_update`, `set_led`, `set_timezone`, `set_ntp`, `add_dns_redirect`, `remove_dns_redirect`, `create_vlan`, `delete_vlan`.

Syslog `level` is a number 0–7. Config runs from the global prompt (`end` leaves interface context only) and is saved with `write memory`.

## Safety

Reads run allowlisted `show` commands. Writes check MAC, IP, and hostname values before SSH. Router passwords and Grafana admin passwords stay in `0600` `.env` (never written to `devices.json` or printed to stdout/stderr). The package runs strictly local-first with zero third-party telemetry.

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

## License

MIT. Independent community tool. Test config changes on a lab network first.
