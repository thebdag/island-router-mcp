import { AxiError } from "axi-sdk-js";
import { flagBool, flagString, parseFlags } from "../args.js";
import {
  callCore,
  deviceFromContext,
  type CliContext,
} from "../session.js";
import { dispatchConfigure, type ConfigureParams } from "../../core/configure.js";
import { auditWriteAttempt, markDenied, type AuditAttempt } from "../../core/audit.js";
import { isReadOnlyMode, ReadOnlyModeError } from "../../core/readOnly.js";

const ACTIONS = [
  "add-dhcp",
  "remove-dhcp",
  "set-syslog",
  "remove-syslog",
  "set-hostname",
  "set-auto-update",
  "update",
  "clear-update",
  "set-led",
  "set-timezone",
  "set-ntp",
  "add-dns-redirect",
  "remove-dns-redirect",
  "create-vlan",
  "delete-vlan",
] as const;

type Action = (typeof ACTIONS)[number];

const ACTION_TO_CORE: Record<Action, string> = {
  "add-dhcp": "add_dhcp",
  "remove-dhcp": "remove_dhcp",
  "set-syslog": "set_syslog",
  "remove-syslog": "remove_syslog",
  "set-hostname": "set_hostname",
  "set-auto-update": "set_auto_update",
  update: "update",
  "clear-update": "clear_update",
  "set-led": "set_led",
  "set-timezone": "set_timezone",
  "set-ntp": "set_ntp",
  "add-dns-redirect": "add_dns_redirect",
  "remove-dns-redirect": "remove_dns_redirect",
  "create-vlan": "create_vlan",
  "delete-vlan": "delete_vlan",
};

const ACTION_FLAGS: Record<Action, string[]> = {
  "add-dhcp": ["device", "mac", "ip", "hostname", "confirm"],
  "remove-dhcp": ["device", "mac", "confirm"],
  "set-syslog": ["device", "server-ip", "port", "level", "protocol", "confirm"],
  "remove-syslog": ["device", "confirm"],
  "set-hostname": ["device", "hostname", "confirm"],
  "set-auto-update": ["device", "days", "time", "confirm"],
  update: ["device", "url", "confirm"],
  "clear-update": ["device", "confirm"],
  "set-led": ["device", "level", "confirm"],
  "set-timezone": ["device", "timezone", "confirm"],
  "set-ntp": ["device", "server", "confirm"],
  "add-dns-redirect": ["device", "domain", "redirect-server", "confirm"],
  "remove-dns-redirect": ["device", "domain", "confirm"],
  "create-vlan": [
    "device",
    "vlan-id",
    "parent",
    "cidr",
    "description",
    "dhcp-server",
    "dhcp-scope",
    "dhcp-lease",
    "confirm",
  ],
  "delete-vlan": ["device", "vlan-id", "confirm"],
};

const REQUIRED_FLAGS: Partial<Record<Action, readonly string[]>> = {
  "add-dhcp": ["mac", "ip"],
  "remove-dhcp": ["mac"],
  "set-syslog": ["server-ip"],
  "set-hostname": ["hostname"],
  "set-auto-update": ["days"],
  "set-led": ["level"],
  "set-timezone": ["timezone"],
  "set-ntp": ["server"],
  "add-dns-redirect": ["domain", "redirect-server"],
  "remove-dns-redirect": ["domain"],
  "create-vlan": ["vlan-id", "parent", "cidr"],
  "delete-vlan": ["vlan-id"],
};

/** An update can print a lot of progress; its outcome is at the end. */
const MAX_UPDATE_OUTPUT = 2_000;

function requireFlag(
  flags: Record<string, string | boolean>,
  name: string,
  action: string,
): string {
  const value = flagString(flags, name);
  if (!value) {
    throw new AxiError(`--${name} is required for ${action}`, "VALIDATION_ERROR", [
      `island-axi configure ${action} --help`,
    ]);
  }
  return value;
}

function resolveAction(actionRaw: string | undefined): Action {
  if (!actionRaw || actionRaw === "--help") {
    throw new AxiError("configure action is required", "VALIDATION_ERROR", [
      `actions: ${ACTIONS.join(", ")}`,
      "island-axi configure <action> ... --confirm",
    ]);
  }
  if (!(ACTIONS as readonly string[]).includes(actionRaw)) {
    throw new AxiError(`unknown configure action: ${actionRaw}`, "VALIDATION_ERROR", [
      `valid actions: ${ACTIONS.join(", ")}`,
    ]);
  }
  return actionRaw as Action;
}

function parseConfigureFlags(
  args: string[],
  action: Action,
): Record<string, string | boolean> {
  const { positionals, flags } = parseFlags(args);
  if (positionals.length > 0) {
    throw new AxiError(
      `unexpected argument '${positionals[0]}'`,
      "VALIDATION_ERROR",
      [`island-axi configure ${action} --help`],
    );
  }

  const known = ACTION_FLAGS[action];
  const unknown = Object.keys(flags).filter((key) => !known.includes(key));
  if (unknown.length > 0) {
    const validFlags = known.map((flag) => `--${flag}`).join(", ");
    throw new AxiError(
      `unknown flag --${unknown[0]} for \`configure ${action}\``,
      "VALIDATION_ERROR",
      [`valid flags: ${validFlags}`],
    );
  }

  if (!flagBool(flags, "confirm")) {
    throw markDenied(
      new AxiError(
        "mutations require --confirm (no interactive prompts)",
        "VALIDATION_ERROR",
        ["Re-run with --confirm after reviewing the change"],
      ),
    );
  }
  return flags;
}

function validateRequiredFlags(flags: Record<string, string | boolean>, action: Action): void {
  for (const name of REQUIRED_FLAGS[action] ?? []) {
    requireFlag(flags, name, action);
  }
}

export async function configureCommand(
  args: string[],
  context?: CliContext,
): Promise<Record<string, unknown>> {
  const action = resolveAction(args[0]);
  const coreAction = ACTION_TO_CORE[action];
  const rawFlags = parseFlags(args.slice(1)).flags;
  const attempt: AuditAttempt = {
    surface: "axi",
    deviceId: flagString(rawFlags, "device") ?? null,
    action: coreAction,
    params: rawFlags,
  };
  return auditWriteAttempt(attempt, () => runConfigure(args, action, attempt, context));
}

async function runConfigure(
  args: string[],
  action: Action,
  attempt: AuditAttempt,
  context?: CliContext,
): Promise<Record<string, unknown>> {
  if (isReadOnlyMode()) {
    throw markDenied(
      new AxiError(new ReadOnlyModeError(ACTION_TO_CORE[action]).message, "READ_ONLY", [
        "Read commands (status, interfaces, config, ...) still work",
      ]),
    );
  }
  const flags = parseConfigureFlags(args.slice(1), action);
  validateRequiredFlags(flags, action);

  const device = deviceFromContext(context, flagString(flags, "device"));
  attempt.deviceId = device.id;
  const portStr = flagString(flags, "port");
  const levelStr = flagString(flags, "level");
  const vlanIdStr = flagString(flags, "vlan-id");
  const dhcpLeaseStr = flagString(flags, "dhcp-lease");
  const dhcpServerFlag = flags["dhcp-server"];

  const params: ConfigureParams = {
    action: ACTION_TO_CORE[action],
    mac: flagString(flags, "mac"),
    ip: flagString(flags, "ip"),
    hostname: flagString(flags, "hostname"),
    server_ip: flagString(flags, "server-ip"),
    port: portStr ? Number.parseInt(portStr, 10) : undefined,
    level: action === "set-syslog" && levelStr
      ? Number.parseInt(levelStr, 10)
      : undefined,
    protocol: flagString(flags, "protocol"),
    days: flagString(flags, "days"),
    time_str: flagString(flags, "time"),
    url: flagString(flags, "url"),
    led_level: action === "set-led" && levelStr
      ? Number.parseInt(levelStr, 10)
      : undefined,
    timezone: flagString(flags, "timezone"),
    ntp_server: flagString(flags, "server"),
    domain: flagString(flags, "domain"),
    redirect_server: flagString(flags, "redirect-server"),
    vlan_id: vlanIdStr ? Number.parseInt(vlanIdStr, 10) : undefined,
    parent: flagString(flags, "parent"),
    cidr: flagString(flags, "cidr"),
    description: flagString(flags, "description"),
    dhcp_server: dhcpServerFlag !== undefined ? flagBool(flags, "dhcp-server") : undefined,
    dhcp_scope: flagString(flags, "dhcp-scope"),
    dhcp_lease: dhcpLeaseStr ? Number.parseInt(dhcpLeaseStr, 10) : undefined,
  };
  attempt.params = params;
  const result = await callCore(() => dispatchConfigure(device, params, { surface: "axi" }));

  const compact: Record<string, unknown> = { ...result };
  // Replies worth reading stay visible: the core repeats any it does not know in `unexpected_replies`.
  delete compact.config_output;
  delete compact.write_output;
  delete compact.days_output;
  delete compact.time_output;
  delete compact.clear_output;
  if (typeof compact.update_output === "string") {
    compact.update_output = compact.update_output.slice(-MAX_UPDATE_OUTPUT);
  }
  delete compact.version_history;
  if (typeof compact.reservations === "string") delete compact.reservations;
  if (typeof compact.ntp_config === "string") delete compact.ntp_config;

  const helpByAction: Partial<Record<Action, string[]>> = {
    "add-dhcp": ["Run `island-axi dhcp` to list reservations"],
    "remove-dhcp": ["Run `island-axi dhcp` to verify"],
    "set-syslog": ["Run `island-axi logs` to view recent entries"],
    "set-ntp": ["Run `island-axi ntp` to verify sync status"],
    "add-dns-redirect": ["Run `island-axi dns-redirects` to list rules"],
    "remove-dns-redirect": ["Run `island-axi dns-redirects` to verify"],
    "create-vlan": ["Run `island-axi vlans` to inspect VLAN interfaces"],
    "delete-vlan": ["Run `island-axi vlans` to verify removal"],
    update: [
      "Run `island-axi show version` and `island-axi show \"version history\"` to verify",
      "If an update is stuck: `island-axi configure clear-update --confirm`",
    ],
    "clear-update": ["Run `island-axi show version` to verify current firmware"],
  };
  if (helpByAction[action]) compact.help = helpByAction[action];

  return compact;
}
