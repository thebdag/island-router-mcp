/**
 * Checked read commands.
 *
 * The router answers a bad command with one line, `"<word>" is unknown.  Try "?"`
 * (measured on fw 4.1.1); Cisco-style `% …` errors are recognized too. Such a reply
 * used to reach the parsers and come back as "no data". These helpers fail instead,
 * and say when the read-only login may be the reason. Only the first line is checked:
 * show output (logs especially) can legitimately contain words like "failed",
 * "error" or "unknown".
 */

import { runCommand, runCommands, type ShellSession } from "../islandSsh.js";

const MAX_OUTPUT_IN_ERROR = 300;

/** The whole line must be the router's reply, so a line that only mentions "is unknown" is data. */
const UNKNOWN_WORD_RE = /^".*" is unknown\.\s+Try "\?"$/;

/** The router answered a read command with an error. */
export class RouterReadError extends Error {
  readonly command: string;
  readonly errorLine: string;
  readonly readOnlyLogin: boolean;
  /** The router did not know the command: likely a typo, not a permission refusal. */
  readonly unknownCommand: boolean;

  constructor(command: string, errorLine: string, readOnlyLogin: boolean) {
    const unknownCommand = UNKNOWN_WORD_RE.test(errorLine) || /^%\s*unknown\b/i.test(errorLine);
    let hint = "";
    if (readOnlyLogin) {
      hint = unknownCommand
        ? " Check the command first. If it is correct, the read-only login (`readOnlyLogin` in devices.json) " +
          "may not be allowed to run it."
        : " This device reads with its read-only login, which may not be allowed to run it; " +
          "remove `readOnlyLogin` from devices.json to read with the admin login instead.";
    }
    super(`Router refused '${command}': ${errorLine.slice(0, MAX_OUTPUT_IN_ERROR)}.${hint}`);
    this.name = "RouterReadError";
    this.command = command;
    this.errorLine = errorLine;
    this.readOnlyLogin = readOnlyLogin;
    this.unknownCommand = unknownCommand;
  }
}

/**
 * First non-empty line, when it is a CLI error (`"foo" is unknown.  Try "?"` or `% …`); else null.
 * A caret marker line (`   ^`) before the error is skipped.
 */
export function findReadError(output: string): string | null {
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line === "^") continue;
    return line.startsWith("%") || UNKNOWN_WORD_RE.test(line) ? line : null;
  }
  return null;
}

/** Throw `RouterReadError` if the router answered `command` with an error. */
export function assertReadSucceeded(session: ShellSession, command: string, output: string): void {
  const errorLine = findReadError(output);
  if (errorLine !== null) {
    throw new RouterReadError(command, errorLine, session.loginRole === "read");
  }
}

/** `runCommand` for show/ping commands: fails on a router error reply. */
export async function runRead(
  session: ShellSession,
  command: string,
  ...rest: [waitMs?: number, maxPages?: number]
): Promise<string> {
  const output = await runCommand(session, command, ...rest);
  assertReadSucceeded(session, command, output);
  return output;
}

/** `runCommands` for show commands: fails on the first router error reply. */
export async function runReads(
  session: ShellSession,
  commands: ReadonlyArray<{ cmd: string; waitMs?: number }>,
): Promise<Record<string, string>> {
  const results = await runCommands(session, [...commands]);
  for (const { cmd } of commands) {
    assertReadSucceeded(session, cmd, results[cmd] ?? "");
  }
  return results;
}
