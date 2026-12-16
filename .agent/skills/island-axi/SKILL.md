---
name: island-axi
description: >
  Operate Island Routers through the island-axi CLI — status, interfaces, neighbors,
  routes, logs, DHCP, VPN, NTP, DNS redirects, ping, VLANs, subscribers (IoT discovery),
  and guarded configure mutations.
  Use whenever a task needs Island Router CLI access over SSH with token-efficient TOON output.
---

# island-axi

Agent ergonomic wrapper around Island Router SSH CLI ([AXI](https://axi.md/) principles).
Prefer this over raw SSH, ad-hoc expect scripts, **and MCP** for agent shell workflows.
(MCP remains available as a thin adapter over the same `src/core/` actions.)

You do not need island-axi installed globally — invoke with:

```sh
# one-step guided setup (creates ~/.island-router/devices.json + .env):
npx island-router-mcp
# after npm install && npm run build in this repo:
node build/cli/island-axi.js <command>
# or npm link / PATH install:
island-axi <command>
# or via npm bin without global install:
npx -y -p island-router-mcp island-axi <command>
```

If output shows a follow-up starting with `island-axi`, run the same binary form you used above.

## Requirements

- `~/.island-router/devices.json` (via `npx island-router-mcp`), `./devices.json` (from `devices.example.json`), **or** `ROUTER_IP` + `ROUTER_PASS` / `ROUTER_KEY`
- Network SSH access to the Island Router (firmware 2.3.2 - 4.1 CLI model)

## When to use

Use island-axi for Island Router read/write: inventory, status, interfaces, ARP neighbors, routes, logs/syslog, running-config, VPN peers, DHCP reservations, NTP, DNS redirects/blocks, ping from the router, VLAN interfaces, subscriber & IoT discovery, allowlisted `show` commands, and guarded config changes.

## Workflow

1. Run `island-axi` with no args for device inventory + next-step hints (content-first).
2. Drill in: `status`, `interfaces`, `neighbors`, `routes`, `logs`, `dhcp`, `vpns`, `ntp`, `vlans`, `subscribers`.
3. Target a device with `--device <id>` after the command.
4. Discover & classify IoT devices: `island-axi subscribers --category iot`.
5. Create VLANs: `island-axi configure create-vlan --vlan-id <id> --parent <iface> --cidr <ip/prefix> --confirm`.
6. Follow `help:` suggestions in every response.

## Commands

```
commands[21]:
  (none)=devices dashboard, devices, status, interfaces, neighbors, routes,
  logs, config, config-diff, vpns, dhcp, ntp, dns-redirects, ping, vlans,
  subscribers, show, audit, firmware-snapshot, configure, setup
```

## Tips

- Output is TOON-encoded and token-efficient.
- Large bodies (`config`, `logs`, `show`) truncate by default — use `--full`.
- List schemas stay minimal; request more with `--fields a,b,c`.
- Config commands run at the global prompt — no `configure terminal` on Island CLI.
- Syslog levels are numeric **0–7** (not string names).
- Read commands fail with `ROUTER_REJECTED` when the router refuses them (for example the read-only login, if the device has `readOnlyLogin`, may not run a command); they no longer return empty data.
- `configure` results: `applied` / `configured` / `removed` / `deleted` / `updated` / `cleared` is `true` (saved without an error), `false` (a removal the router still lists, or no update to install) or `null` (not confirmed). `verified` says whether reading the change back shows it. **Never report `null` or `false` as success, and mention it when `true` comes with a `warning`.** When there is a `warning`, tell the user and check the router (`config`, `config-diff`, or `show version` after an update) before any retry; `unexpected_replies` holds router replies the tool does not know.
- `configure` error codes: `UNCONFIRMED` (sent, but no reliable reply: check the router, do not just retry), `ROUTER_REJECTED` (router refused a command; nothing saved with `write memory`), `READ_ONLY` (`ISLAND_READ_ONLY` is set), `CONFIG_ERROR` (invalid `devices.json`), `ROUTER_BUSY` (another Island program held the router for 60 s; nothing was sent, retry later).
- **VLANs & Segmentation:** Island Router isolates distinct LAN/VLAN subnets automatically. Use `island-axi vlans` to inspect VLANs, and `island-axi configure create-vlan` / `delete-vlan` with `--confirm`.
- **IoT & Subscriber Discovery:** `island-axi subscribers [--category iot|media|infrastructure|compute|unknown]` correlates ARP, DHCP leases, reservations, and Island SSDP/mDNS history fingerprinting.
- **Firmware updates (CLI 2.3.2 - 4.1):** there is no read-only “check for updates” show command. Use `island-axi configure update --confirm` (`update [<url>]`) — Island looks for newer firmware and installs if found. Baseline with `show version` / `show version history`. Stuck update: `configure clear-update --confirm`.
- Install ambient context: `island-axi setup hooks`
- Deep CLI reference: see skill `island-router-cli` in this repo (and https://docs.islandrouter.com/island-router-cli-2.3.2).

## Cannot do

Tell the user when a request needs one of these, instead of trying a workaround:

- **Island users, groups, filters, schedules, pauses:** Island app only. The router CLI has no commands for them.
- **Anything not in `island-axi configure --help`** (for example port forwarding, firewall, VPN setup, passwords and SSH keys, backup, restore, `rollback`, reboot): needs the Island app or a person in a direct SSH session as `admin`.
- **Config through `show`:** `show` runs only allowlisted `show` commands.
- **Unsaved changes:** every `configure` action saves with `write memory` at once (except firmware `update` and `clear-update`).
- **Writes as `user`:** the `user` login is read-only. Writes need `admin`.
