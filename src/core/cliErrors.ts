/**
 * Detect Island Router CLI error output so write actions can stop before
 * `write memory` instead of persisting a failed or partial change.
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
    if (CLI_ERROR_PATTERNS.some((re) => re.test(line))) {
      return line;
    }
  }
  return null;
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
  const errorLine = findCliError(output);
  if (errorLine !== null) {
    throw new CliCommandError(cmd, output, errorLine, context);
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
