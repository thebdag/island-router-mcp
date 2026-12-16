/**
 * Sort the router's replies to write commands: an error (stop before `write memory`),
 * a reply known to be harmless, or words not seen before (shown to the user as unconfirmed).
 */

/**
 * Line patterns the Island CLI (and Cisco-style shells) use for errors:
 * `% Unknown command`, `% Incomplete command`, `% Invalid input detected`,
 * `Error: …`, `Ambiguous command`, `… failed`, and the live Island reply
 * `"<word>" is unknown.  Try "?"`.
 */
const CLI_ERROR_PATTERNS: readonly RegExp[] = [
  /^%/,
  /\bis unknown\b/i,
  /\btry "\?"/i,
  /^error\b/i,
  /\berror:/i,
  /^invalid\b/i,
  /\binvalid (?:input|command|argument|value|parameter|address|interface)\b/i,
  /\bunknown command\b/i,
  /\bambiguous command\b/i,
  /\bincomplete command\b/i,
  /\bfailed\b/i,
  // Refusals in plain words. Only phrases that say the request itself was not carried out.
  /\b(?:permission|access) denied\b/i,
  /\bnot (?:permitted|allowed|authori[sz]ed|supported)\b/i,
  /\bno space\b/i,
  /\b(?:disk|flash|nvram|storage|file ?system)(?: is)? full\b/i,
  /\bread-?only (?:file ?system|mode|user|login|account|access)\b|\bis read-?only\b/i,
  /\b(?:request|operation|command|change|write|save|update)(?: was)? (?:refused|rejected|denied|aborted|cancell?ed)\b/i,
  /^(?:cannot|can't|could not|unable to|no such)\b/i,
];

/** A count of zero failures, as in `12 packages, 0 failed`. Not `block 0 failed`. */
const NONE_FAILED_RE = /(?:^|[,;:(]\s*|\d \w+ (?:and )?)(?:0|no|none|zero)(?: \w+){0,2} failed\b/gi;

/** Replies that only say the command was done, matched against a whole line. */
const HARMLESS_REPLY_PATTERNS: readonly RegExp[] = [
  /^(?:\[ok\]|ok|done|success|saved)[.!]?$/i,
  /^(?:building|saving|writing) (?:running-|startup-)?config(?:uration)?[ .]*(?:\[ok\]|ok|done)?\.?$/i,
  /^(?:running-|startup-)?config(?:uration)? (?:has been |was )?saved[.!]?$/i,
];

const MAX_OUTPUT_IN_ERROR = 500;

/** Drop trailing periods and whitespace (so messages don't end in "..") without a backtracking regex. */
function trimTrailingDots(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === "." || text[end - 1]!.trim() === "")) end -= 1;
  return text.slice(0, end);
}

/** Return the first line of `output` that looks like a CLI error, or null. */
export function findCliError(output: string): string | null {
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const judged = line.replace(NONE_FAILED_RE, "");
    if (CLI_ERROR_PATTERNS.some((re) => re.test(judged))) {
      return line;
    }
  }
  return null;
}

/** True when every line of `output` is blank or only says that the command was done. */
export function isHarmlessReply(output: string): boolean {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .every((line) => line === "" || HARMLESS_REPLY_PATTERNS.some((re) => re.test(line)));
}

export interface CliErrorContext {
  /** Commands that already succeeded in this action (applied to running-config, not saved). */
  applied?: readonly string[];
  /** False for actions that never run `write memory` (update / clear_update). */
  persists?: boolean;
}

/** The router rejected a command. Nothing was saved with `write memory`. */
export class CliCommandError extends Error {
  readonly command: string;
  readonly routerOutput: string;
  readonly errorLine: string;
  readonly appliedCommands: readonly string[];

  constructor(command: string, routerOutput: string, errorLine: string, context: CliErrorContext = {}) {
    const applied = context.applied ?? [];
    const parts = [`Router rejected '${command}': ${trimTrailingDots(errorLine)}.`];
    if (command === "write memory") {
      parts.push(
        "The change is in running-config but startup-config was NOT saved; it will be lost on reboot unless saved.",
      );
    } else if (context.persists !== false) {
      parts.push("write memory was skipped, so startup-config was not overwritten.");
      if (applied.length > 0) {
        parts.push(`Already applied to running-config (not saved): ${applied.join("; ")}.`);
      }
    } else {
      parts.push("Check 'show version' before retrying.");
    }
    super(parts.join(" "));
    this.name = "CliCommandError";
    this.command = command;
    this.routerOutput = routerOutput.slice(0, MAX_OUTPUT_IN_ERROR);
    this.errorLine = errorLine;
    this.appliedCommands = [...applied];
  }
}

/** Throw `CliCommandError` when `output` (cleaned router output for `cmd`) contains an error. */
export function assertCliSuccess(cmd: string, output: string, context: CliErrorContext = {}): void {
  // A cancelled update is what `clear update` is for.
  const judged = cmd === "clear update" ? output.replace(/\bupdate(?: was)? (?:aborted|cancell?ed)\b/gi, "") : output;
  const errorLine = findCliError(judged);
  if (errorLine !== null) {
    throw new CliCommandError(cmd, output, errorLine, context);
  }
}

/** A write was sent, but the router's reply does not show whether it worked. */
export class UnknownOutcomeError extends Error {
  readonly command: string;

  constructor(command: string, message: string, cause: unknown) {
    super(message, { cause });
    this.name = "UnknownOutcomeError";
    this.command = command;
  }
}

/** `create_vlan` failed partway through; startup-config was not overwritten. */
export class VlanPartialFailureError extends Error {
  readonly vlanName: string;
  readonly failedCommand: string;
  readonly appliedCommands: readonly string[];
  readonly leftInterfaceContext: boolean;

  constructor(
    vlanName: string,
    failedCommand: string,
    appliedCommands: readonly string[],
    leftInterfaceContext: boolean,
    cause: unknown,
  ) {
    let reason: string;
    if (cause instanceof CliCommandError) {
      reason = `router replied "${cause.errorLine}"`;
    } else {
      reason = cause instanceof Error ? cause.message : String(cause);
    }
    const parts = [
      `create_vlan failed for ${vlanName} at '${failedCommand}': ${reason}.`,
      "write memory was skipped, so startup-config was not overwritten.",
    ];
    if (appliedCommands.length > 0) {
      parts.push(
        `running-config may hold a partial ${vlanName} (applied: ${appliedCommands.join("; ")}); ` +
          `inspect with the 'config' query, then fix it or run delete_vlan.`,
      );
    }
    if (!leftInterfaceContext) {
      parts.push("Could not confirm the session left interface context; it was closed.");
    }
    super(parts.join(" "), { cause });
    this.name = "VlanPartialFailureError";
    this.vlanName = vlanName;
    this.failedCommand = failedCommand;
    this.appliedCommands = [...appliedCommands];
    this.leftInterfaceContext = leftInterfaceContext;
  }
}
