/**
 * Shared read-only Island Router actions.
 * Returns plain structured data — MCP and AXI adapt presentation.
 */

import { runCommand, type DeviceConfig, type ShellSession } from "../islandSsh.js";
import {
  ALLOWED_SHOW_COMMANDS,
  boundShowCommand,
  isCommandAllowed,
  normalizeShowCommand,
} from "../allowedCommands.js";
import { parseInterfaceDetail, parseInterfaceSummary } from "../parsers/interfaces.js";
import { parseNeighbors, parseRoutes } from "../parsers/routes.js";
import { parseLogEntries, resolveSyslogConfig } from "../parsers/logs.js";
import { parseDhcpReservationsCsv } from "../parsers/dhcp.js";
import { parseVpnPeers } from "../parsers/vpn.js";
import { parseNtpAssociations, parseNtpStatus, resolveNtpConfig } from "../parsers/ntp.js";
import { parsePing, parseSpeedtest, parseVersion } from "../parsers/system.js";
import { parseDnsRedirects } from "../parsers/dnsRedirects.js";
import { parseVlans } from "../parsers/vlans.js";
import { parseSubscribers } from "../parsers/subscribers.js";
import { queryFirmwareSnapshot } from "./firmware.js";
import { queryAudit } from "./fleet.js";
import { assertReadSucceeded, RouterReadError, runRead, runReads } from "./reads.js";
import { withReadSession } from "./session.js";
import { validateSafe, validateSingleToken } from "./validate.js";

export { queryAudit } from "./fleet.js";
export { queryFirmwareSnapshot } from "./firmware.js";

export async function queryStatus(dev: DeviceConfig) {
  const commands = [
    { cmd: "show interface summary", waitMs: 2000 },
    { cmd: "show ip interface", waitMs: 2000 },
    { cmd: "show ip routes", waitMs: 2000 },
    { cmd: "show ip neighbors", waitMs: 2000 },
    { cmd: "show version", waitMs: 2000 },
    { cmd: "show stats", waitMs: 2000 },
    { cmd: "show clock", waitMs: 1500 },
  ];
  const result = await withReadSession(dev, (session) => runReads(session, commands));

  return {
    device_id: dev.id,
    host: dev.host,
    interfaces: parseInterfaceSummary(result["show interface summary"] ?? ""),
    ip_interfaces: result["show ip interface"],
    routes: parseRoutes(result["show ip routes"] ?? ""),
    neighbors: parseNeighbors(result["show ip neighbors"] ?? ""),
    version: parseVersion(result["show version"] ?? ""),
    stats: result["show stats"],
    clock: result["show clock"],
  };
}

export async function queryInterfaces(dev: DeviceConfig, detail = false) {
  const cmd = detail ? "show interface" : "show interface summary";
  const output = await withReadSession(dev, (s) => runRead(s, cmd, 3000));
  const parsed = detail ? parseInterfaceDetail(output) : parseInterfaceSummary(output);
  return { device_id: dev.id, command: cmd, interfaces: parsed };
}

export async function queryNeighbors(dev: DeviceConfig) {
  const output = await withReadSession(dev, (s) => runRead(s, "show ip neighbors", 2000));
  const neighbors = parseNeighbors(output);
  return { device_id: dev.id, count: neighbors.length, neighbors };
}

export async function queryRoutes(dev: DeviceConfig) {
  const output = await withReadSession(dev, (s) => runRead(s, "show ip routes", 2000));
  const routes = parseRoutes(output);
  return { device_id: dev.id, count: routes.length, routes };
}

/**
 * The running-config, or the router's refusal: the read-only login may not be allowed to run
 * it. Anything else, such as a timeout or a lost connection, still throws.
 */
async function readConfigOrRefusal(s: ShellSession): Promise<string | RouterReadError> {
  try {
    return await runRead(s, "show running-config", 4000);
  } catch (err) {
    if (err instanceof RouterReadError) return err;
    throw err;
  }
}

/**
 * Settings that need the running-config. After a refusal only the show output is left, so
 * `enabled` is null (unknown) rather than false, and `warning` says why.
 */
function resolveSettings<T extends { enabled: boolean }>(
  config: string | RouterReadError,
  resolve: (runningConfig: string) => T,
): Omit<T, "enabled"> & { enabled: boolean | null; warning?: string } {
  if (typeof config === "string") return resolve(config);
  const shown = resolve("");
  return {
    ...shown,
    enabled: shown.enabled || null,
    warning: `These settings could not be fully read. ${config.message}`,
  };
}

export async function queryLogs(dev: DeviceConfig) {
  const result = await withReadSession(dev, async (s) => ({
    log: await runRead(s, "show log", 3000),
    syslog: await runRead(s, "show syslog", 2000),
    config: await readConfigOrRefusal(s),
  }));
  const entries = parseLogEntries(result.log);
  return {
    device_id: dev.id,
    count: entries.length,
    syslog_config: resolveSettings(result.config, (c) => resolveSyslogConfig(result.syslog, c)),
    entries: entries.slice(-100),
  };
}

export async function queryConfig(dev: DeviceConfig) {
  const config = await withReadSession(dev, (s) => runRead(s, "show running-config", 4000));
  return { device_id: dev.id, config };
}

export async function queryConfigDiff(dev: DeviceConfig) {
  const output = await withReadSession(dev, (s) =>
    runRead(s, "show running-config differences", 4000),
  );
  return {
    device_id: dev.id,
    command: "show running-config differences",
    output,
  };
}

export async function queryVpns(dev: DeviceConfig) {
  const output = await withReadSession(dev, (s) => runRead(s, "show vpns", 2000));
  return { device_id: dev.id, vpn: parseVpnPeers(output) };
}

export async function queryDhcpReservations(dev: DeviceConfig) {
  const output = await withReadSession(dev, (s) =>
    runRead(s, "show ip dhcp-reservations csv", 2000),
  );
  const reservations = parseDhcpReservationsCsv(output);
  return { device_id: dev.id, count: reservations.length, reservations };
}

export async function querySpeedtest(dev: DeviceConfig) {
  const output = await withReadSession(dev, (s) => runRead(s, "show speedtest", 3000));
  const speedtest_results = parseSpeedtest(output);
  return { device_id: dev.id, count: speedtest_results.length, speedtest_results };
}

/** First event per device (`%m` is the MAC), one JSON object per line; every event would be megabytes. */
export async function queryHistory(dev: DeviceConfig, time = "1h") {
  validateSingleToken(time, "time");
  const cmd = `show history begin ${time} first %m format json`;
  const output = await withReadSession(dev, (s) => runRead(s, cmd, 5000));
  return { device_id: dev.id, command: cmd, time_range: time, output };
}

export async function queryNtp(dev: DeviceConfig) {
  const result = await withReadSession(dev, async (s) => ({
    ntp: await runRead(s, "show ntp", 2000),
    status: await runRead(s, "show ntp status", 2000),
    associations: await runRead(s, "show ntp associations", 2000),
    config: await readConfigOrRefusal(s),
  }));
  return {
    device_id: dev.id,
    ntp_config: resolveSettings(result.config, (c) => resolveNtpConfig(result.ntp, c)),
    status: parseNtpStatus(result.status),
    associations: parseNtpAssociations(result.associations),
  };
}

export async function queryDnsRedirects(dev: DeviceConfig) {
  const output = await withReadSession(dev, (s) => runRead(s, "show running-config", 4000));
  const dns_redirects = parseDnsRedirects(output);
  return { device_id: dev.id, count: dns_redirects.length, dns_redirects };
}

export async function queryCommand(dev: DeviceConfig, command: string) {
  // First, because it says why; `isCommandAllowed` still decides.
  const cmd = boundShowCommand(normalizeShowCommand(command));
  if (!isCommandAllowed(command)) {
    throw new Error(
      `Command not allowed: '${command}'. Only read-only show commands are permitted. Allowed: ${ALLOWED_SHOW_COMMANDS.join(", ")}`,
    );
  }
  const output = await withReadSession(dev, (s) => runRead(s, cmd, 3000));
  return { device_id: dev.id, command: cmd, output };
}

/** The router pings until Ctrl-C, so stop it after about five packets. */
const PING_DURATION_MS = 5_000;

export async function queryPing(dev: DeviceConfig, target: string) {
  validateSingleToken(target, "target");
  if (target.startsWith("-")) {
    throw new Error(`Invalid target: '${target}' (cannot start with '-')`);
  }
  const cmd = `ping ${target}`;
  const output = await withReadSession(dev, async (s) => {
    const out = await runCommand(s, cmd, 3000, undefined, { interruptAfterMs: PING_DURATION_MS });
    assertReadSucceeded(s, cmd, out);
    return out;
  });
  return { device_id: dev.id, ping: parsePing(output) };
}

export async function queryVlans(dev: DeviceConfig) {
  const result = await withReadSession(dev, async (s) => ({
    config: await runRead(s, "show running-config", 4000),
    summary: await runRead(s, "show interface summary", 2000),
  }));
  const summaries = parseInterfaceSummary(result.summary);
  const vlans = parseVlans(result.config, summaries);
  return {
    device_id: dev.id,
    count: vlans.length,
    vlans,
  };
}

export async function querySubscribers(
  dev: DeviceConfig,
  time = "1d",
  category?: string,
) {
  validateSingleToken(time, "time");
  if (category) validateSafe(category, "category");
  const result = await withReadSession(dev, async (s) => ({
    neighbors: await runRead(s, "show ip neighbors", 2000),
    reservations: await runRead(s, "show ip dhcp-reservations csv", 2000),
    dhcpd: await runRead(s, "show stats json dhcpd", 2000),
    history: await runRead(s, `show history begin ${time} first %m format json`, 4000),
  }));
  const neighbors = parseNeighbors(result.neighbors);
  const reservations = parseDhcpReservationsCsv(result.reservations);
  let subscribers = parseSubscribers({
    neighbors,
    reservations,
    dhcpdStatsRaw: result.dhcpd,
    historyRaw: result.history,
  });
  if (category) {
    const targetCat = category.trim().toLowerCase();
    subscribers = subscribers.filter((s) => s.category.toLowerCase() === targetCat);
  }
  return {
    device_id: dev.id,
    count: subscribers.length,
    time_range: time,
    category: category ?? null,
    subscribers,
  };
}

export const QUERY_ACTIONS = [
  "status",
  "interfaces",
  "neighbors",
  "routes",
  "logs",
  "config",
  "config_diff",
  "vpns",
  "dhcp_reservations",
  "speedtest",
  "history",
  "ntp",
  "dns_redirects",
  "command",
  "ping",
  "vlans",
  "subscribers",
  "audit",
  "firmware_snapshot",
] as const;

export type QueryAction = (typeof QUERY_ACTIONS)[number];

export interface QueryParams {
  action: QueryAction;
  command?: string;
  target?: string;
  detail?: boolean;
  time?: string;
  category?: string;
  baseline?: string;
}

/** Dispatch a read action by name. */
export async function dispatchQuery(dev: DeviceConfig, params: QueryParams) {
  switch (params.action) {
    case "status":
      return queryStatus(dev);
    case "interfaces":
      return queryInterfaces(dev, params.detail ?? false);
    case "neighbors":
      return queryNeighbors(dev);
    case "routes":
      return queryRoutes(dev);
    case "logs":
      return queryLogs(dev);
    case "config":
      return queryConfig(dev);
    case "config_diff":
      return queryConfigDiff(dev);
    case "vpns":
      return queryVpns(dev);
    case "dhcp_reservations":
      return queryDhcpReservations(dev);
    case "speedtest":
      return querySpeedtest(dev);
    case "history":
      return queryHistory(dev, params.time);
    case "ntp":
      return queryNtp(dev);
    case "dns_redirects":
      return queryDnsRedirects(dev);
    case "vlans":
      return queryVlans(dev);
    case "subscribers":
      return querySubscribers(dev, params.time ?? "1d", params.category);
    case "command": {
      if (!params.command) throw new Error("'command' parameter required for action='command'");
      return queryCommand(dev, params.command);
    }
    case "ping": {
      if (!params.target) throw new Error("'target' parameter required for action='ping'");
      return queryPing(dev, params.target);
    }
    case "audit":
      return queryAudit(dev, params.baseline);
    case "firmware_snapshot":
      return queryFirmwareSnapshot(dev);
    default:
      throw new Error(`Unknown action: '${String(params.action)}'`);
  }
}
