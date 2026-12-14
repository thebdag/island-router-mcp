/**
 * Shared write actions for Island Router.
 * Config commands run at the global prompt (no configure terminal).
 */

import {
  runCommand,
  type CommandOptions,
  type DeviceConfig,
  type ShellSession,
} from "../islandSsh.js";
import { parseDnsRedirects } from "../parsers/dnsRedirects.js";
import { parseInterfaceSummary } from "../parsers/interfaces.js";
import { parseSyslogConfig } from "../parsers/logs.js";
import { parseVersion } from "../parsers/system.js";
import { parseVlans } from "../parsers/vlans.js";
import { annotateAuditAttempt, auditWriteAttempt, type AuditSurface } from "./audit.js";
import { assertCliSuccess, findCliError, VlanPartialFailureError } from "./cliErrors.js";
import { assertWritesAllowed } from "./readOnly.js";

export { VlanPartialFailureError };
import { withSession } from "./session.js";
import { SYSLOG_LEVEL_NAMES } from "./syslog.js";
import {
  requireParam,
  validateCidr,
  validateDescription,
  validateDhcpLease,
  validateDhcpScope,
  validateDomain,
  validateHostname,
  validateInterfaceName,
  validateIp,
  validateLedLevel,
  validateMac,
  validatePort,
  validateSafe,
  validateSingleToken,
  validateSyslogLevel,
  validateSyslogProtocol,
  validateVlanId,
} from "./validate.js";

/**
 * Runs the config commands of one write action on one session, checking each
 * command's output for CLI errors before moving on (and before `write memory`).
 */
class ConfigStep {
  readonly applied: string[] = [];

  constructor(
    private readonly session: ShellSession,
    private readonly persists = true,
  ) {}

  /** Run a config command; throw `CliCommandError` if the router rejected it. */
  async run(cmd: string, waitMs: number, maxPages?: number, options?: CommandOptions): Promise<string> {
    const out =
      maxPages === undefined
        ? await runCommand(this.session, cmd, waitMs)
        : await runCommand(this.session, cmd, waitMs, maxPages, options);
    assertCliSuccess(cmd, out, { applied: this.applied, persists: this.persists });
    this.applied.push(cmd);
    return out;
  }

  /** `write memory`, checked like any other command. */
  save(): Promise<string> {
    return this.run("write memory", 3000);
  }
}

export async function configAddDhcp(
  dev: DeviceConfig,
  mac: string,
  ip: string,
  hostname?: string,
) {
  validateMac(mac);
  validateIp(ip);
  if (hostname) validateHostname(hostname);

  const result = await withSession(dev, async (s) => {
    const step = new ConfigStep(s);
    let cmd = `ip dhcp-reserve ${ip} ${mac}`;
    if (hostname) cmd += ` ${hostname}`;
    const configOut = await step.run(cmd, 2000);
    const writeOut = await step.save();
    const verify = await runCommand(s, "show ip dhcp-reservations", 2000);
    return { configOut, writeOut, verify };
  });

  return {
    applied: true,
    device_id: dev.id,
    mac,
    ip,
    hostname: hostname ?? null,
    config_output: result.configOut,
    write_output: result.writeOut,
    reservations: result.verify,
  };
}

export async function configRemoveDhcp(dev: DeviceConfig, mac: string) {
  validateMac(mac);

  const result = await withSession(dev, async (s) => {
    const step = new ConfigStep(s);
    const configOut = await step.run(`no ip dhcp-reserve ${mac}`, 2000);
    const writeOut = await step.save();
    const verify = await runCommand(s, "show ip dhcp-reservations", 2000);
    return { configOut, writeOut, verify };
  });

  return {
    removed: true,
    device_id: dev.id,
    mac,
    config_output: result.configOut,
    write_output: result.writeOut,
    reservations: result.verify,
  };
}

export async function configSyslog(
  dev: DeviceConfig,
  serverIp: string,
  port: number,
  level: number,
  protocol: string,
) {
  validateIp(serverIp);
  validatePort(port);
  validateSyslogLevel(level);
  const normalizedProtocol = validateSyslogProtocol(protocol);

  const result = await withSession(dev, async (s) => {
    const step = new ConfigStep(s);
    const serverArg = port === 514 ? serverIp : `${serverIp}:${port}`;
    await step.run(`syslog server ${serverArg}`, 2000);
    await step.run(`syslog level ${level}`, 1500);
    await step.run(`syslog protocol ${normalizedProtocol}`, 1500);
    const writeOut = await step.save();
    const verify = await runCommand(s, "show syslog", 2000);
    return { writeOut, verify };
  });

  return {
    configured: true,
    device_id: dev.id,
    server_ip: serverIp,
    port,
    level,
    level_name: SYSLOG_LEVEL_NAMES[level] ?? "unknown",
    protocol: normalizedProtocol,
    write_output: result.writeOut,
    verified_config: parseSyslogConfig(result.verify),
  };
}

export async function configRemoveSyslog(dev: DeviceConfig) {
  const result = await withSession(dev, async (s) => {
    const step = new ConfigStep(s);
    const configOut = await step.run("no syslog server", 2000);
    const writeOut = await step.save();
    const verify = await runCommand(s, "show syslog", 2000);
    return { configOut, writeOut, verify };
  });

  return {
    removed: true,
    device_id: dev.id,
    config_output: result.configOut,
    write_output: result.writeOut,
    verified_config: parseSyslogConfig(result.verify),
  };
}

export async function configHostname(dev: DeviceConfig, hostname: string) {
  validateHostname(hostname);

  const result = await withSession(dev, async (s) => {
    const step = new ConfigStep(s);
    const configOut = await step.run(`hostname ${hostname}`, 2000);
    const writeOut = await step.save();
    return { configOut, writeOut };
  });

  return {
    configured: true,
    device_id: dev.id,
    hostname,
    config_output: result.configOut,
    write_output: result.writeOut,
  };
}

export async function configAutoUpdate(
  dev: DeviceConfig,
  days: string,
  time?: string,
) {
  validateSafe(days, "days");
  if (!days.trim()) {
    throw new Error("Invalid days — cannot be empty");
  }
  if (time) {
    validateSingleToken(time, "time");
  }

  const result = await withSession(dev, async (s) => {
    const step = new ConfigStep(s);
    const daysOut = await step.run(`auto-update days ${days}`, 2000);
    let timeOut = "";
    if (time) {
      timeOut = await step.run(`auto-update time ${time}`, 2000);
    }
    const writeOut = await step.save();
    return { daysOut, timeOut, writeOut };
  });

  return {
    configured: true,
    device_id: dev.id,
    days,
    time: time ?? null,
    days_output: result.daysOut,
    time_output: result.timeOut || null,
    write_output: result.writeOut,
  };
}

/** Island CLI `update` / `update <url>`. URL is allowlisted; not interpolated. */
function firmwareUpdateCommand(url?: string): string {
  if (!url) return "update";
  validateSafe(url, "url");
  if (!/^[A-Za-z0-9][A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]*$/.test(url)) {
    throw new Error(`Invalid update url: '${url}'`);
  }
  return ["update", url].join(" ");
}

/** Firmware downloads can stream progress for a long time; allow up to 30 minutes. */
const UPDATE_TIMEOUT_MS = 30 * 60_000;

/**
 * Check for / install firmware (or package) updates.
 * Per Island CLI (fw 2.3.2 - 4.1+): `update [<url>]` looks for newer firmware and,
 * if found, downloads and installs it. No `write memory` (not a config change).
 * @see https://docs.islandrouter.com/island-router-cli-2.3.2/commands/update.md
 */
export async function configUpdate(dev: DeviceConfig, url?: string) {
  const cmd = firmwareUpdateCommand(url);
  const result = await withSession(dev, async (s) => {
    const step = new ConfigStep(s, false);
    // Downloads can pause for long stretches: only the returning prompt means
    // done (never silence), up to UPDATE_TIMEOUT_MS.
    const updateOut = await step.run(cmd, 8000, 120, {
      timeoutMs: UPDATE_TIMEOUT_MS,
      requirePrompt: true,
    });
    const versionOut = await runCommand(s, "show version", 2000);
    const historyOut = await runCommand(s, "show version history", 3000);
    return { updateOut, versionOut, historyOut };
  });

  return {
    updated: true,
    device_id: dev.id,
    url: url ?? null,
    update_output: result.updateOut,
    version: parseVersion(result.versionOut),
    version_history: result.historyOut,
  };
}

/**
 * Stop / clean up an incomplete pending or stuck update.
 * @see https://docs.islandrouter.com/island-router-cli-2.3.2/commands/clear-update.md
 */
export async function configClearUpdate(dev: DeviceConfig) {
  const result = await withSession(dev, async (s) => {
    const step = new ConfigStep(s, false);
    const clearOut = await step.run("clear update", 3000);
    const versionOut = await runCommand(s, "show version", 2000);
    return { clearOut, versionOut };
  });

  return {
    cleared: true,
    device_id: dev.id,
    clear_output: result.clearOut,
    version: parseVersion(result.versionOut),
  };
}

export async function configLed(dev: DeviceConfig, ledLevel: number) {
  validateLedLevel(ledLevel);

  const result = await withSession(dev, async (s) => {
    const step = new ConfigStep(s);
    const configOut = await step.run(`led level ${ledLevel}`, 2000);
    const writeOut = await step.save();
    return { configOut, writeOut };
  });

  return {
    configured: true,
    device_id: dev.id,
    led_level: ledLevel,
    config_output: result.configOut,
    write_output: result.writeOut,
  };
}

export async function configTimezone(dev: DeviceConfig, timezone: string) {
  validateSingleToken(timezone, "timezone");

  const result = await withSession(dev, async (s) => {
    const step = new ConfigStep(s);
    const configOut = await step.run(`timezone ${timezone}`, 2000);
    const writeOut = await step.save();
    const verify = await runCommand(s, "show clock", 1500);
    return { configOut, writeOut, verify };
  });

  return {
    configured: true,
    device_id: dev.id,
    timezone,
    config_output: result.configOut,
    write_output: result.writeOut,
    clock_after: result.verify,
  };
}

export async function configNtp(dev: DeviceConfig, ntpServer: string) {
  validateSingleToken(ntpServer, "ntp_server");

  const result = await withSession(dev, async (s) => {
    const step = new ConfigStep(s);
    const configOut = await step.run(`ntp ${ntpServer}`, 2000);
    const writeOut = await step.save();
    const verify = await runCommand(s, "show ntp", 2000);
    return { configOut, writeOut, verify };
  });

  return {
    configured: true,
    device_id: dev.id,
    ntp_server: ntpServer,
    config_output: result.configOut,
    write_output: result.writeOut,
    ntp_config: result.verify,
  };
}

export async function configAddDnsRedirect(
  dev: DeviceConfig,
  domain: string,
  redirectServer: string,
) {
  validateDomain(domain);
  validateIp(redirectServer);

  const result = await withSession(dev, async (s) => {
    const step = new ConfigStep(s);
    const configOut = await step.run(`ip dns redirect ${domain} ${redirectServer}`, 2000);
    const writeOut = await step.save();
    const verify = await runCommand(s, "show running-config", 4000);
    return { configOut, writeOut, verify };
  });

  return {
    applied: true,
    device_id: dev.id,
    domain,
    redirect_server: redirectServer,
    config_output: result.configOut,
    write_output: result.writeOut,
    active_redirects: parseDnsRedirects(result.verify),
  };
}

export async function configRemoveDnsRedirect(dev: DeviceConfig, domain: string) {
  validateDomain(domain);

  const result = await withSession(dev, async (s) => {
    const step = new ConfigStep(s);
    const configOut = await step.run(`no ip dns redirect ${domain}`, 2000);
    const writeOut = await step.save();
    const verify = await runCommand(s, "show running-config", 4000);
    return { configOut, writeOut, verify };
  });

  return {
    removed: true,
    device_id: dev.id,
    domain,
    config_output: result.configOut,
    write_output: result.writeOut,
    active_redirects: parseDnsRedirects(result.verify),
  };
}

export interface CreateVlanOptions {
  vlanId: number;
  parent: string;
  cidr: string;
  description?: string;
  dhcpServer?: boolean;
  dhcpScope?: string;
  dhcpLease?: number;
}

/** Send `end` after a failed interface step. True only if the router accepted it. */
async function tryLeaveInterface(s: ShellSession): Promise<boolean> {
  try {
    const out = await runCommand(s, "end", 2000);
    return findCliError(out) === null;
  } catch {
    return false;
  }
}

export async function configCreateVlan(
  dev: DeviceConfig,
  opts: CreateVlanOptions,
) {
  validateVlanId(opts.vlanId);
  validateInterfaceName(opts.parent);
  validateCidr(opts.cidr);
  if (opts.dhcpScope) validateDhcpScope(opts.dhcpScope);
  if (opts.dhcpLease !== undefined) validateDhcpLease(opts.dhcpLease);
  if (opts.description) validateDescription(opts.description);

  const vlanName = `vlan${opts.vlanId}`;
  const dhcpServer = opts.dhcpServer ?? true;

  const interfaceCommands = [
    `interface ${vlanName}`,
    `parent ${opts.parent}`,
    `ip autoconfig ${dhcpServer ? "lan" : "lan-no-dhcp"}`,
    `ip address ${opts.cidr}`,
    `ip dhcp-server ${dhcpServer ? "on" : "off"}`,
  ];
  if (opts.dhcpScope) interfaceCommands.push(`ip dhcp-scope ${opts.dhcpScope}`);
  if (opts.dhcpLease) interfaceCommands.push(`ip dhcp-lease ${opts.dhcpLease}`);
  if (opts.description) interfaceCommands.push(`description "${opts.description}"`);

  const result = await withSession(dev, async (s) => {
    const step = new ConfigStep(s);
    const commandsOut: string[] = [];
    let current = interfaceCommands[0]!;
    // True from `interface vlan<id>` until a successful `end`.
    let inInterface = false;
    let failure: { err: unknown; command: string } | undefined;

    try {
      for (const cmd of interfaceCommands) {
        current = cmd;
        inInterface = true;
        commandsOut.push(await step.run(cmd, 2000));
      }
      current = "end";
      commandsOut.push(await step.run("end", 2000));
      inInterface = false;
    } catch (err) {
      failure = { err, command: current };
    } finally {
      // Never leave the session in interface context after a failure.
      if (inInterface && s.closed !== true) {
        inInterface = !(await tryLeaveInterface(s));
      }
      if (inInterface) s.broken = true;
    }

    if (failure) {
      throw new VlanPartialFailureError(
        vlanName,
        failure.command,
        step.applied.filter((c) => c !== "end"),
        !inInterface,
        failure.err,
      );
    }

    const writeOut = await step.save();
    const runConfig = await runCommand(s, "show running-config", 4000);
    const summary = await runCommand(s, "show interface summary", 2000);
    return { commandsOut, writeOut, runConfig, summary };
  });

  const vlans = parseVlans(result.runConfig, parseInterfaceSummary(result.summary));
  const createdVlan = vlans.find((v) => v.vlanId === opts.vlanId);

  return {
    applied: true,
    device_id: dev.id,
    vlan_id: opts.vlanId,
    name: vlanName,
    parent: opts.parent,
    cidr: opts.cidr,
    dhcp_server: dhcpServer,
    dhcp_scope: opts.dhcpScope ?? null,
    dhcp_lease: opts.dhcpLease ?? null,
    description: opts.description ?? null,
    write_output: result.writeOut,
    vlan: createdVlan ?? null,
    active_vlans: vlans,
  };
}

export async function configDeleteVlan(dev: DeviceConfig, vlanId: number) {
  validateVlanId(vlanId);
  const vlanName = `vlan${vlanId}`;

  const result = await withSession(dev, async (s) => {
    const step = new ConfigStep(s);
    const configOut = await step.run(`no interface ${vlanName}`, 2000);
    const writeOut = await step.save();
    const runConfig = await runCommand(s, "show running-config", 4000);
    const summary = await runCommand(s, "show interface summary", 2000);
    return { configOut, writeOut, runConfig, summary };
  });

  const vlans = parseVlans(result.runConfig, parseInterfaceSummary(result.summary));

  return {
    deleted: true,
    device_id: dev.id,
    vlan_id: vlanId,
    name: vlanName,
    config_output: result.configOut,
    write_output: result.writeOut,
    active_vlans: vlans,
  };
}

export const CONFIGURE_ACTIONS = [
  "add_dhcp",
  "remove_dhcp",
  "set_syslog",
  "remove_syslog",
  "set_hostname",
  "set_auto_update",
  "update",
  "clear_update",
  "set_led",
  "set_timezone",
  "set_ntp",
  "add_dns_redirect",
  "remove_dns_redirect",
  "create_vlan",
  "delete_vlan",
] as const;

export type ConfigureAction = (typeof CONFIGURE_ACTIONS)[number];

export interface ConfigureParams {
  action: string;
  mac?: string;
  ip?: string;
  hostname?: string;
  server_ip?: string;
  port?: number;
  level?: number;
  protocol?: string;
  days?: string;
  domain?: string;
  redirect_server?: string;
  time_str?: string;
  led_level?: number;
  timezone?: string;
  ntp_server?: string;
  /** Optional firmware/package URL or filename for action=`update`. */
  url?: string;
  vlan_id?: number;
  parent?: string;
  cidr?: string;
  description?: string;
  dhcp_server?: boolean;
  dhcp_scope?: string;
  dhcp_lease?: number;
}

type ConfigureHandler = (dev: DeviceConfig, p: ConfigureParams) => Promise<Record<string, unknown>>;

const configureHandlers: Record<string, ConfigureHandler> = {
  add_dhcp: (dev, p) =>
    configAddDhcp(dev, requireParam(p.mac, "mac"), requireParam(p.ip, "ip"), p.hostname),
  remove_dhcp: (dev, p) => configRemoveDhcp(dev, requireParam(p.mac, "mac")),
  set_syslog: (dev, p) =>
    configSyslog(
      dev,
      requireParam(p.server_ip, "server_ip"),
      p.port ?? 514,
      p.level ?? 7,
      p.protocol ?? "udp",
    ),
  remove_syslog: (dev) => configRemoveSyslog(dev),
  set_hostname: (dev, p) => configHostname(dev, requireParam(p.hostname, "hostname")),
  set_auto_update: (dev, p) =>
    configAutoUpdate(dev, requireParam(p.days, "days"), p.time_str),
  update: (dev, p) => configUpdate(dev, p.url),
  clear_update: (dev) => configClearUpdate(dev),
  set_led: (dev, p) => {
    if (p.led_level === undefined) throw new Error("'led_level' required for set_led");
    return configLed(dev, p.led_level);
  },
  set_timezone: (dev, p) => configTimezone(dev, requireParam(p.timezone, "timezone")),
  set_ntp: (dev, p) => configNtp(dev, requireParam(p.ntp_server, "ntp_server")),
  add_dns_redirect: (dev, p) => {
    if (!p.domain) throw new Error("'domain' required for add_dns_redirect");
    if (!p.redirect_server) {
      throw new Error(
        "'redirect_server' required for add_dns_redirect (use '0.0.0.0' to block/sinkhole)",
      );
    }
    return configAddDnsRedirect(dev, p.domain, p.redirect_server);
  },
  remove_dns_redirect: (dev, p) =>
    configRemoveDnsRedirect(dev, requireParam(p.domain, "domain")),
  create_vlan: (dev, p) => {
    if (p.vlan_id === undefined) throw new Error("'vlan_id' required for create_vlan");
    const parent = requireParam(p.parent, "parent");
    const cidr = requireParam(p.cidr, "cidr");
    return configCreateVlan(dev, {
      vlanId: p.vlan_id,
      parent,
      cidr,
      description: p.description,
      dhcpServer: p.dhcp_server,
      dhcpScope: p.dhcp_scope,
      dhcpLease: p.dhcp_lease,
    });
  },
  delete_vlan: (dev, p) => {
    if (p.vlan_id === undefined) throw new Error("'vlan_id' required for delete_vlan");
    return configDeleteVlan(dev, p.vlan_id);
  },
};

export interface ConfigureContext {
  /** Calling surface, recorded in the audit log. */
  surface?: AuditSurface;
}

/**
 * Dispatch a configure action — shared by MCP, AXI and the ADK agents.
 * Refuses every action in read-only mode (before any SSH), and writes one audit
 * record per attempt unless an outer adapter attempt already does.
 */
export async function dispatchConfigure(
  dev: DeviceConfig,
  params: ConfigureParams,
  context: ConfigureContext = {},
): Promise<Record<string, unknown>> {
  return auditWriteAttempt(
    {
      surface: context.surface ?? "core",
      deviceId: dev.id,
      routerUser: dev.username,
      action: params.action,
      params,
    },
    async () => {
      // Outer adapters (MCP, AXI) opened the attempt before they knew the device.
      annotateAuditAttempt({ deviceId: dev.id, routerUser: dev.username });
      assertWritesAllowed(params.action);
      const handler = configureHandlers[params.action];
      if (!handler) throw new Error(`Unknown configure action: '${params.action}'`);
      return handler(dev, params);
    },
  );
}
