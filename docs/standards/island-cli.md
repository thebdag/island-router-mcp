# Island Router CLI semantics

Reference, loaded on demand. The short rule lives in the root `AGENTS.md`; full command syntax is in `.agent/skills/island-router-cli/SKILL.md` (fw 2.3.2 - 4.1).

## Not Cisco IOS

| Aspect | Cisco IOS | Island Router |
|---|---|---|
| Configuration entry | `configure terminal` required | Config commands work from the global prompt |
| CLI modes | EXEC → Config → Interface Config | Global context + interface context only |
| `end` command | Returns from config to EXEC | Exits interface context to global |
| `configure terminal` | Enters config mode | Accepted but **unnecessary** |
| Syslog level | String names (`info`, `warning`) | **Numeric 0-7** (0=critical, 7=verbose) |

Rules for config handlers:

- Issue commands directly at the global prompt. Never wrap them in `configure terminal` → `end` (`npm run verify:invariants` fails on it).
- Do not assume separate EXEC/config prompts beyond interface context.
- `interface <name>` enters interface context; `end` returns to global.
- Changes persist only after `write memory`.

## Syntax corrections

Verified against the official CLI Reference Guide (firmware 2.3.2).

| What was assumed | What the router actually accepts |
|---|---|
| `syslog server <IP> <port>` | `syslog server <IP>:<port>` (colon separator) |
| `syslog level info` | `syslog level <0-7>` (numeric severity, not keyword) |
| `led level <0-3>` | `led level <0-100>` (percentage, not level) |
| `auto-update schedule <cron>` | `auto-update days <day>...` + `auto-update time <hh:mm>` |
| `update check` / read-only update probe | `update` (checks for newer firmware and installs if found; optional `[<url>]`) |
| `show update` | (none): use `show version` / `show version history`; availability check is `update` |
| `ip dns mode manual` | `ip dns mode recursive` or `https <name>` or `dnssec` |
| `configure terminal` required for config | Config commands work from any context |
| `end` returns from config to EXEC | `end` exits interface context to global |

## Read allowlist (`src/allowedCommands.ts`)

The only list of raw `show` commands that MCP `command` and AXI `show` may run.

1. Only read-only `show` commands: never `clear`, `write`, `reload`, etc.
2. Prefix matching: `"show log"` also permits `"show log kernel"`.
3. Qualifiers are checked too: `show log clear` (erases the log) and tail modes (`show history wait`, `show log wait`, `show log end`, `show speedtest wait`) are refused, so is a quote inside a word (`"x"clear`). `show history` with no `begin` gets `begin 10m`, and `end` alone is refused.
4. A new command with a qualifier that changes the router or never ends needs an entry in `CHECKED_COMMANDS`.

## Discovered capabilities not yet exposed as actions

| Feature | Show command | Config command | Notes |
|---|---|---|---|
| SNMP | `show snmp` | `snmp-server community/host/user` | SNMPv1/v2c/v3 |
| Packet capture | — | `tcpdump interface <name> filter <spec>` | Live BPF capture |
| DNS over HTTPS | — | `ip dns mode https cloudflare\|google\|opendns` | Encrypted DNS |
| Port forwarding | — | `ip port-forward tcp\|udp [pub-ip:]port target` | DNAT rules |
| VPN peer mgmt | `show vpns` | `vpn peer <id> remote-ip/shutdown/visible` | WireGuard peers |
| History instances | `show history` | `history <name> interval/filter/url` | Automated ETL |
| Backup config | — | `backup url/interval/days` | Scheduled backup |
