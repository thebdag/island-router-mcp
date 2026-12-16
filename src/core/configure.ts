/**
 * Shared write actions for Island Router.
 * Config commands run at the global prompt (no configure terminal).
 */

import { isIP } from "node:net";
import {
  runCommand,
  SshLateOutputError,
  type CommandOptions,
  type DeviceConfig,
  type ShellSession,
} from "../islandSsh.js";
import { parseDnsRedirects, type DnsRedirect } from "../parsers/dnsRedirects.js";
import { parseInterfaceSummary } from "../parsers/interfaces.js";
import { resolveSyslogConfig, type SyslogConfig } from "../parsers/logs.js";
import { parseVersion } from "../parsers/system.js";
import { parseVlans, type VlanInterface } from "../parsers/vlans.js";
import { annotateAuditAttempt, auditWriteAttempt, type AuditSurface } from "./audit.js";
import {
  assertCliSuccess,
  CliCommandError,
  findCliError,
  isHarmlessReply,
  UnknownOutcomeError,
  VlanPartialFailureError,
} from "./cliErrors.js";
import { assertWritesAllowed } from "./readOnly.js";
import { runRead } from "./reads.js";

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

/** What reading a change back shows. `null`: the router does not show enough to tell. */
interface ReadBack {
  verified: boolean | null;
  /** What is missing or different. */
  detail?: string;
  /** `verified` only means "no longer listed": no proof when the router's reply was not understood. */
  byAbsence?: boolean;
}

/** The part of a result that says how far the change can be trusted. */
interface ChangeReport {
  /** Reading the change back: `true` shows it, `false` does not, `null` could not tell. */
  verified: boolean | null;
  /** Replies the tool does not know: neither an error nor a plain "OK". */
  unexpected_replies?: Array<{ command: string; reply: string }>;
  warning?: string;
}

interface SavedChange<R> {
  /**
   * `true`: the router accepted and saved the change, or shows it when read back.
   * `null`: not confirmed; `report.warning` says why.
   */
  done: true | null;
  /** Replies to the config commands, in order. */
  replies: string[];
  writeOut: string;
  /** What was read back, or null when that failed. */
  read: R | null;
  report: ChangeReport;
}

const MAX_UNEXPECTED_REPLY = 2_000;

/**
 * Runs the commands of one write action on one session, checking each reply for CLI errors
 * before moving on (and before `write memory`). Without a reply that can be trusted it stops
 * and says the outcome is unknown. Replies it does not know are kept for the result.
 */
class ConfigStep {
  readonly applied: string[] = [];
  private readonly unexpected: Array<{ command: string; reply: string }> = [];

  constructor(
    private readonly session: ShellSession,
    private readonly persists = true,
  ) {
    if (session.echoes === false) {
      throw new Error(
        "This router does not echo commands, so its replies cannot be matched to the changes sent. Nothing was changed.",
      );
    }
  }

  /** Run a config command; throw `CliCommandError` if the router rejected it. */
  async run(cmd: string, waitMs: number, maxPages?: number, options?: CommandOptions): Promise<string> {
    let out: string;
    try {
      out =
        maxPages === undefined
          ? await runCommand(this.session, cmd, waitMs)
          : await runCommand(this.session, cmd, waitMs, maxPages, options);
    } catch (err) {
      throw this.unknownOutcome(cmd, err);
    }
    this.judge(cmd, out);
    this.applied.push(cmd);
    return out;
  }

  /** `write memory`, checked like any other command. */
  save(): Promise<string> {
    return this.run("write memory", 3000);
  }

  /** Read after the change is done: a failure here must not look like a failed change. */
  async readBack<R>(read: () => Promise<R>): Promise<{ value: R } | { error: string }> {
    try {
      return { value: await read() };
    } catch (err) {
      this.session.broken = true;
      // Output that came late still belongs to the change, and may be its error.
      if (err instanceof SshLateOutputError && err.earlierCommand === this.applied.at(-1)) {
        this.judge(err.earlierCommand, err.lateOutput);
      }
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Sum up the action once its commands have run. */
  report({ verified: shown, detail, byAbsence }: ReadBack): { done: true | null; report: ChangeReport } {
    const known = this.unexpected.length === 0;
    const verified = byAbsence && !known ? null : shown;
    const saved = !this.unexpected.some(({ command }) => command === "write memory");
    const done = (verified === true ? saved : verified === null && known) || null;
    const warnings: string[] = [];
    if (!done && !known) {
      const commands = this.unexpected.map(({ command }) => `'${command}'`).join(", ");
      warnings.push(`Not confirmed: the reply to ${commands} is not one this tool knows (see unexpected_replies).`);
    }
    if (detail) {
      let outcome = "Not verified";
      if (known && this.persists) {
        outcome =
          verified === null
            ? "Saved, but not verified"
            : "The router accepted and saved it without an error, but reading it back does not confirm it";
      }
      warnings.push(`${outcome}: ${detail}.`);
    }
    if (warnings.length > 0) warnings.push("Check the router before retrying.");
    return {
      done,
      report: {
        verified,
        ...(known ? {} : { unexpected_replies: this.unexpected }),
        ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
      },
    };
  }

  private judge(cmd: string, reply: string): void {
    assertCliSuccess(cmd, reply, { applied: this.applied, persists: this.persists });
    if (!isHarmlessReply(reply)) {
      this.unexpected.push({ command: cmd, reply: reply.slice(0, MAX_UNEXPECTED_REPLY) });
    }
  }

  /** The command was sent, but the router's reply does not show whether it worked. */
  private unknownOutcome(cmd: string, err: unknown): Error {
    const parts = [`No reliable reply to '${cmd}': ${err instanceof Error ? err.message : String(err)}.`];
    if (cmd === "write memory") {
      parts.push("The state is unknown: startup-config may or may not hold the change. Check with the config_diff query.");
    } else if (this.persists) {
      parts.push("The state is unknown: the router may or may not have applied it. write memory was not sent.");
    } else {
      parts.push(
        "The state is unknown: it may have finished, or still be running on the router. Check 'show version' before retrying.",
      );
    }
    if (this.applied.length > 0) parts.push(`Sent before it without an error: ${this.applied.join("; ")}.`);
    return new UnknownOutcomeError(cmd, parts.join(" "), err);
  }
}

/** Make a change, save it with `write memory`, then read it back with `read` and judge it with `check`. */
function saveChange<R>(
  dev: DeviceConfig,
  change: (step: ConfigStep, session: ShellSession) => Promise<string[]>,
  read: (session: ShellSession) => Promise<R>,
  check: (read: R) => ReadBack,
): Promise<SavedChange<R>> {
  return withSession(dev, async (s) => {
    const step = new ConfigStep(s);
    const replies = await change(step, s);
    const writeOut = await step.save();
    const result = await step.readBack(() => read(s));
    const shown = "value" in result ? result.value : null;
    const verdict =
      "value" in result ? check(result.value) : { verified: null, detail: `reading it back failed (${result.error})` };
    return { replies, writeOut, read: shown, ...step.report(verdict) };
  });
}

/** Whether a removal worked: `false` when the router still shows what was to be removed. */
function removed(change: SavedChange<unknown>): boolean | null {
  return change.report.verified === false ? false : change.done;
}

/** Check a removal: `stillShown` says whether the router still lists the item. */
function gone(stillShown: boolean, detail: string): ReadBack {
  return stillShown ? { verified: false, detail } : { verified: true, byAbsence: true };
}

async function readRunningConfig(s: ShellSession): Promise<string> {
  const config = await runRead(s, "show running-config", 4000);
  // Otherwise a removed item would count as gone because nothing at all was shown.
  if (!config) throw new Error("the router returned an empty running-config");
  return config;
}

/** The value after `key` in the first running-config line that starts with it, or undefined. */
function configValue(runConfig: string, key: string): string | undefined {
  return runConfig
    .split("\n")
    .map((line) => line.trim().replaceAll('"', "").replace(/\s+/g, " "))
    .find((line) => line.toLowerCase().startsWith(`${key} `))
    ?.slice(key.length + 1);
}

/** Compare a setting with what the router shows; `ifMissing` is the verdict when it shows nothing. */
function compare(
  name: string,
  wanted: string | number,
  shown: string | number | null | undefined,
  ifMissing: false | null,
): ReadBack {
  if (shown === null || shown === undefined) return { verified: ifMissing, detail: `the router does not show ${name}` };
  if (String(shown).toLowerCase() === String(wanted).toLowerCase()) return { verified: true };
  return { verified: false, detail: `${name} is '${shown}', not '${wanted}'` };
}

/** Verified only if every check is; `false` if any check found something wrong. */
function allOf(checks: readonly ReadBack[]): ReadBack {
  const open = checks.filter(({ verified }) => verified !== true);
  if (open.length === 0) return { verified: true };
  return {
    verified: open.some(({ verified }) => verified === false) ? false : null,
    detail: open.map(({ detail }) => detail).join("; "),
  };
}

/** The reservation rows for `mac`, each as a list of lower-case words. */
function reservationRows(listing: string, mac: string): string[][] {
  const digits = (text: string): string => text.toLowerCase().replace(/[:.-]/g, "");
  return listing
    .split("\n")
    .map((row) => row.toLowerCase().split(/[\s,"]+/))
    .filter((words) => words.some((word) => digits(word) === digits(mac)));
}

const readReservations = (s: ShellSession): Promise<string> => runRead(s, "show ip dhcp-reservations", 2000);

export async function configAddDhcp(
  dev: DeviceConfig,
  mac: string,
  ip: string,
  hostname?: string,
) {
  validateMac(mac);
  validateIp(ip);
  if (hostname) validateHostname(hostname);

  const wanted = hostname ? [ip, hostname] : [ip];
  const change = await saveChange(
    dev,
    async (step) => [await step.run(`ip dhcp-reserve ${ip} ${mac}${hostname ? ` ${hostname}` : ""}`, 2000)],
    readReservations,
    (listing) => {
      const rows = reservationRows(listing, mac);
      if (rows.length === 0) return { verified: false, detail: `${mac} is not in the list of reservations` };
      if (rows.some((row) => wanted.every((value) => row.includes(value.toLowerCase())))) return { verified: true };
      return { verified: false, detail: `the reservation for ${mac} does not show ${wanted.join(" and ")}` };
    },
  );

  return {
    applied: change.done,
    device_id: dev.id,
    mac,
    ip,
    hostname: hostname ?? null,
    config_output: change.replies[0],
    write_output: change.writeOut,
    reservations: change.read,
    ...change.report,
  };
}

export async function configRemoveDhcp(dev: DeviceConfig, mac: string) {
  validateMac(mac);

  let ip: string | undefined;
  const change = await saveChange(
    dev,
    async (step, s) => {
      // The router wants the address too: `no ip dhcp-reserve <mac>` gets "Invalid IP address".
      const [row] = reservationRows(await readReservations(s), mac);
      if (!row) throw new Error(`There is no DHCP reservation for ${mac}. Nothing was changed.`);
      ip = row.find((word) => isIP(word) !== 0);
      if (!ip) throw new Error(`The router lists ${mac} without an IP address. Nothing was changed.`);
      return [await step.run(`no ip dhcp-reserve ${ip} ${mac}`, 2000)];
    },
    readReservations,
    (listing) => gone(reservationRows(listing, mac).length > 0, `${mac} is still in the list of reservations`),
  );

  return {
    removed: removed(change),
    device_id: dev.id,
    mac,
    ip,
    config_output: change.replies[0],
    write_output: change.writeOut,
    reservations: change.read,
    ...change.report,
  };
}

const readSyslog = async (s: ShellSession): Promise<SyslogConfig> =>
  resolveSyslogConfig(await runRead(s, "show syslog", 2000), await readRunningConfig(s));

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
  const levelName = SYSLOG_LEVEL_NAMES[level] ?? "unknown";

  const change = await saveChange(
    dev,
    async (step) => [
      await step.run(`syslog server ${port === 514 ? serverIp : `${serverIp}:${port}`}`, 2000),
      await step.run(`syslog level ${level}`, 1500),
      await step.run(`syslog protocol ${normalizedProtocol}`, 1500),
    ],
    readSyslog,
    (shown) => {
      if (!shown.server) return { verified: false, detail: "the router does not show a syslog server" };
      const [host, inlinePort] = shown.server.split(":");
      return allOf([
        compare("syslog server", serverIp, host, false),
        // The router leaves out the port when it is the default.
        compare("syslog port", port, shown.port ?? inlinePort ?? 514, false),
        compare("syslog level", level, shown.level === levelName ? level : shown.level, null),
        compare("syslog protocol", normalizedProtocol, shown.protocol, null),
      ]);
    },
  );

  return {
    configured: change.done,
    device_id: dev.id,
    server_ip: serverIp,
    port,
    level,
    level_name: levelName,
    protocol: normalizedProtocol,
    write_output: change.writeOut,
    verified_config: change.read,
    ...change.report,
  };
}

export async function configRemoveSyslog(dev: DeviceConfig) {
  const change = await saveChange(
    dev,
    async (step) => [await step.run("no syslog server", 2000)],
    readSyslog,
    ({ server }) => gone(server !== null, `the router still shows syslog server ${server}`),
  );

  return {
    removed: removed(change),
    device_id: dev.id,
    config_output: change.replies[0],
    write_output: change.writeOut,
    verified_config: change.read,
    ...change.report,
  };
}

export async function configHostname(dev: DeviceConfig, hostname: string) {
  validateHostname(hostname);

  const change = await saveChange(
    dev,
    async (step) => [await step.run(`hostname ${hostname}`, 2000)],
    readRunningConfig,
    (config) => compare("hostname", hostname, configValue(config, "hostname"), null),
  );

  return {
    configured: change.done,
    device_id: dev.id,
    hostname,
    config_output: change.replies[0],
    write_output: change.writeOut,
    ...change.report,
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

  // `3:00` and `03:00` are the same time.
  const shortTime = (text: string | undefined): string | undefined => text?.replace(/^0(?=\d:)/, "");
  const change = await saveChange(
    dev,
    async (step) => {
      const replies = [await step.run(`auto-update days ${days}`, 2000)];
      if (time) replies.push(await step.run(`auto-update time ${time}`, 2000));
      return replies;
    },
    readRunningConfig,
    (config) => {
      const checks = [compare("auto-update days", days.trim(), configValue(config, "auto-update days"), null)];
      if (time) {
        const shown = shortTime(configValue(config, "auto-update time"));
        checks.push(compare("auto-update time", shortTime(time)!, shown, null));
      }
      return allOf(checks);
    },
  );

  return {
    configured: change.done,
    device_id: dev.id,
    days,
    time: time ?? null,
    days_output: change.replies[0],
    time_output: change.replies[1] || null,
    write_output: change.writeOut,
    ...change.report,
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

/** The version number in `show version` output, without dates or uptime that change by themselves. */
function firmwareNumber(showVersion: string): string | undefined {
  return /\d+(?:\.\d+)+[\w.-]*/.exec(parseVersion(showVersion).firmware)?.[0];
}

/** True when `update` ended by saying that there was nothing to install, and installed nothing. */
function foundNoUpdate(updateOut: string): boolean {
  const last = updateOut.trimEnd().split("\n").at(-1) ?? "";
  return (
    /\bno (?:\w+ ){0,2}(?:updates?|upgrades?|firmware|versions?)\b|\bup[- ]to[- ]date\b|\balready (?:running|at|on|the latest)\b/i.test(last) &&
    !/\b(?:install|download|upgrad|fetch|flash|writ|appl|reboot|restart)/i.test(updateOut)
  );
}

/**
 * Check for / install firmware (or package) updates.
 * Per Island CLI (fw 2.3.2 - 4.1+): `update [<url>]` looks for newer firmware and,
 * if found, downloads and installs it. No `write memory` (not a config change).
 * `updated` is `true` only when `show version` changed, `false` when the router said there
 * was nothing to install, and `null` otherwise: `warning` and `update_output` then tell more.
 * @see https://docs.islandrouter.com/island-router-cli-2.3.2/commands/update.md
 */
export async function configUpdate(dev: DeviceConfig, url?: string) {
  const cmd = firmwareUpdateCommand(url);
  const { before, updateOut, version, history } = await withSession(dev, async (s) => {
    const step = new ConfigStep(s, false);
    const before = firmwareNumber(await runRead(s, "show version", 2000));
    // Downloads can pause for long stretches: only the returning prompt means
    // done (never silence), up to UPDATE_TIMEOUT_MS.
    const updateOut = await step.run(cmd, 8000, 120, {
      timeoutMs: UPDATE_TIMEOUT_MS,
      requirePrompt: true,
    });
    // The router may restart at any moment now.
    const version = await step.readBack(() => runRead(s, "show version", 2000));
    const history =
      "value" in version ? await step.readBack(() => runRead(s, "show version history", 3000)) : version;
    return { before, updateOut, version, history };
  });

  const after = "value" in version ? firmwareNumber(version.value) : undefined;
  let updated: boolean | null = null;
  if (before && after && before !== after) updated = true;
  else if (foundNoUpdate(updateOut)) updated = false;

  let warning: string | undefined;
  if (!after) {
    const reason = "error" in version ? ` (${version.error})` : "";
    warning =
      `The update command finished without an error, but the version could not be read afterwards${reason}. ` +
      "The router may be restarting. Check 'show version' before retrying.";
  } else if (updated === null) {
    warning =
      `The update command finished without an error, but the router still shows version ${after}. New firmware ` +
      "may need a restart: read update_output, and check 'show version' before retrying.";
  }

  return {
    updated,
    device_id: dev.id,
    url: url ?? null,
    update_output: updateOut,
    version: "value" in version ? parseVersion(version.value) : null,
    version_history: "value" in history ? history.value : null,
    verified: updated || null,
    ...(warning ? { warning } : {}),
  };
}

/**
 * Stop / clean up an incomplete pending or stuck update.
 * @see https://docs.islandrouter.com/island-router-cli-2.3.2/commands/clear-update.md
 */
export async function configClearUpdate(dev: DeviceConfig) {
  return withSession(dev, async (s) => {
    const step = new ConfigStep(s, false);
    const clearOut = await step.run("clear update", 3000);
    const version = await step.readBack(() => runRead(s, "show version", 2000));
    // No show command tells whether an update is pending.
    const { done, report } = step.report({ verified: null });
    return {
      cleared: done,
      device_id: dev.id,
      clear_output: clearOut,
      version: "value" in version ? parseVersion(version.value) : null,
      ...report,
    };
  });
}

export async function configLed(dev: DeviceConfig, ledLevel: number) {
  validateLedLevel(ledLevel);

  const change = await saveChange(
    dev,
    async (step) => [await step.run(`led level ${ledLevel}`, 2000)],
    readRunningConfig,
    (config) => compare("led level", ledLevel, configValue(config, "led level"), null),
  );

  return {
    configured: change.done,
    device_id: dev.id,
    led_level: ledLevel,
    config_output: change.replies[0],
    write_output: change.writeOut,
    ...change.report,
  };
}

export async function configTimezone(dev: DeviceConfig, timezone: string) {
  validateSingleToken(timezone, "timezone");

  const change = await saveChange(
    dev,
    async (step) => [await step.run(`timezone ${timezone}`, 2000)],
    async (s) => ({ clock: await runRead(s, "show clock", 1500), config: await readRunningConfig(s) }),
    ({ config }) => compare("timezone", timezone, configValue(config, "timezone"), null),
  );

  return {
    configured: change.done,
    device_id: dev.id,
    timezone,
    config_output: change.replies[0],
    write_output: change.writeOut,
    clock_after: change.read?.clock ?? null,
    ...change.report,
  };
}

export async function configNtp(dev: DeviceConfig, ntpServer: string) {
  validateSingleToken(ntpServer, "ntp_server");

  const change = await saveChange(
    dev,
    async (step) => [await step.run(`ntp ${ntpServer}`, 2000)],
    async (s) => ({ ntp: await runRead(s, "show ntp", 2000), config: await readRunningConfig(s) }),
    ({ config }) => {
      // `ntp <server>...`: one line may list several servers.
      const servers = config.split("\n").flatMap((line) => /^\s*ntp\s+(\S.*)/i.exec(line)?.[1]?.split(/\s+/) ?? []);
      return servers.some((server) => server.toLowerCase() === ntpServer.toLowerCase())
        ? { verified: true }
        : { verified: false, detail: `running-config does not list NTP server ${ntpServer}` };
    },
  );

  return {
    configured: change.done,
    device_id: dev.id,
    ntp_server: ntpServer,
    config_output: change.replies[0],
    write_output: change.writeOut,
    ntp_config: change.read?.ntp ?? null,
    ...change.report,
  };
}

const readDnsRedirects = async (s: ShellSession): Promise<DnsRedirect[]> =>
  parseDnsRedirects(await readRunningConfig(s));

/** The servers `domain` is redirected to. */
function redirectsOf(redirects: readonly DnsRedirect[], domain: string): string[] {
  return redirects.filter((r) => r.domain.toLowerCase() === domain.toLowerCase()).map((r) => r.server);
}

export async function configAddDnsRedirect(
  dev: DeviceConfig,
  domain: string,
  redirectServer: string,
) {
  validateDomain(domain);
  validateIp(redirectServer);

  const change = await saveChange(
    dev,
    async (step) => [await step.run(`ip dns redirect ${domain} ${redirectServer}`, 2000)],
    readDnsRedirects,
    (redirects) => {
      const servers = redirectsOf(redirects, domain);
      const shown = servers.includes(redirectServer) ? redirectServer : servers[0];
      return compare(`the redirect for ${domain}`, redirectServer, shown, false);
    },
  );

  return {
    applied: change.done,
    device_id: dev.id,
    domain,
    redirect_server: redirectServer,
    config_output: change.replies[0],
    write_output: change.writeOut,
    active_redirects: change.read,
    ...change.report,
  };
}

export async function configRemoveDnsRedirect(dev: DeviceConfig, domain: string) {
  validateDomain(domain);

  const change = await saveChange(
    dev,
    async (step) => [await step.run(`no ip dns redirect ${domain}`, 2000)],
    readDnsRedirects,
    (redirects) => gone(redirectsOf(redirects, domain).length > 0, `running-config still redirects ${domain}`),
  );

  return {
    removed: removed(change),
    device_id: dev.id,
    domain,
    config_output: change.replies[0],
    write_output: change.writeOut,
    active_redirects: change.read,
    ...change.report,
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

/**
 * Send `end` after a failed interface step. True only if the router accepted it.
 * On a session that is out of step nothing is sent: the router may be waiting for an answer.
 * That session is closed, which ends its interface context too.
 */
async function tryLeaveInterface(s: ShellSession): Promise<boolean> {
  if (s.broken || s.closed) return false;
  try {
    return findCliError(await runCommand(s, "end", 2000)) === null;
  } catch {
    return false;
  }
}

/** Run the commands of one VLAN interface, always leaving interface context or closing the session. */
async function runInterfaceCommands(
  step: ConfigStep,
  s: ShellSession,
  vlanName: string,
  commands: readonly string[],
): Promise<string[]> {
  const replies: string[] = [];
  let current = "";
  try {
    for (const cmd of [...commands, "end"]) {
      current = cmd;
      replies.push(await step.run(cmd, 2000));
    }
    return replies;
  } catch (err) {
    const applied = step.applied.filter((cmd) => cmd !== "end");
    // Without a clear rejection the command may have taken effect.
    const rejected = err instanceof CliCommandError;
    if (!rejected && current !== "end") applied.push(`${current} (no reliable reply, state unknown)`);
    const left = await tryLeaveInterface(s);
    if (!left) s.broken = true;
    const cause = rejected ? err : ((err as Error).cause ?? err);
    throw new VlanPartialFailureError(vlanName, current, applied, left, cause);
  }
}

const readVlans = async (s: ShellSession): Promise<VlanInterface[]> => {
  const config = await readRunningConfig(s);
  return parseVlans(config, parseInterfaceSummary(await runRead(s, "show interface summary", 2000)));
};

/** Compare a VLAN read back from the router with what was asked for. */
function checkVlan(vlan: VlanInterface | undefined, opts: CreateVlanOptions, dhcpServer: boolean): ReadBack {
  const name = `vlan${opts.vlanId}`;
  if (!vlan) return { verified: false, detail: `${name} was not found in running-config` };
  const checks = [
    compare(`${name}'s parent`, opts.parent, vlan.parent, false),
    compare(`${name}'s address`, opts.cidr, vlan.ipAddress, false),
    compare(`${name}'s DHCP server`, dhcpServer ? "on" : "off", vlan.dhcpServer === null ? null : vlan.dhcpServer ? "on" : "off", null),
    compare(`${name}'s autoconfig`, dhcpServer ? "lan" : "lan-no-dhcp", vlan.autoconfig, null),
  ];
  if (opts.dhcpScope) checks.push(compare(`${name}'s DHCP scope`, opts.dhcpScope, vlan.dhcpScope, false));
  if (opts.dhcpLease) checks.push(compare(`${name}'s DHCP lease`, opts.dhcpLease, vlan.dhcpLease, false));
  if (opts.description) checks.push(compare(`${name}'s description`, opts.description, vlan.description, false));
  return allOf(checks);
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

  const find = (vlans: readonly VlanInterface[] | null) => vlans?.find((v) => v.vlanId === opts.vlanId);
  const change = await saveChange(
    dev,
    (step, s) => runInterfaceCommands(step, s, vlanName, interfaceCommands),
    readVlans,
    (vlans) => checkVlan(find(vlans), opts, dhcpServer),
  );

  return {
    applied: change.done,
    device_id: dev.id,
    vlan_id: opts.vlanId,
    name: vlanName,
    parent: opts.parent,
    cidr: opts.cidr,
    dhcp_server: dhcpServer,
    dhcp_scope: opts.dhcpScope ?? null,
    dhcp_lease: opts.dhcpLease ?? null,
    description: opts.description ?? null,
    write_output: change.writeOut,
    vlan: find(change.read) ?? null,
    active_vlans: change.read,
    ...change.report,
  };
}

export async function configDeleteVlan(dev: DeviceConfig, vlanId: number) {
  validateVlanId(vlanId);
  const vlanName = `vlan${vlanId}`;

  const change = await saveChange(
    dev,
    async (step) => [await step.run(`no interface ${vlanName}`, 2000)],
    readVlans,
    (vlans) => gone(vlans.some((v) => v.vlanId === vlanId), `${vlanName} is still in running-config`),
  );

  return {
    deleted: removed(change),
    device_id: dev.id,
    vlan_id: vlanId,
    name: vlanName,
    config_output: change.replies[0],
    write_output: change.writeOut,
    active_vlans: change.read,
    ...change.report,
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
