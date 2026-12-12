/**
 * Server-wide read-only mode: `ISLAND_READ_ONLY=true` (or 1 / yes / on) blocks
 * every configure action on every surface before any SSH connection is opened.
 */

import { markDenied } from "./audit.js";

const TRUE_VALUES = new Set(["true", "1", "yes", "on"]);

export function isReadOnlyMode(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env["ISLAND_READ_ONLY"]?.trim().toLowerCase();
  return raw !== undefined && TRUE_VALUES.has(raw);
}

/** A write was refused because read-only mode is on. */
export class ReadOnlyModeError extends Error {
  readonly action: string;

  constructor(action: string) {
    super(
      `Read-only mode is on (ISLAND_READ_ONLY): configure action '${action}' was refused and no SSH connection was opened. ` +
        "Unset ISLAND_READ_ONLY and restart to allow writes.",
    );
    this.name = "ReadOnlyModeError";
    this.action = action;
  }
}

/** Throw `ReadOnlyModeError` (marked as an audit denial) when read-only mode is on. */
export function assertWritesAllowed(action: string, env: NodeJS.ProcessEnv = process.env): void {
  if (isReadOnlyMode(env)) {
    throw markDenied(new ReadOnlyModeError(action));
  }
}
