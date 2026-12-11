/**
 * installer/axiCommand.ts — Shared helpers for deciding how `island-axi` can be invoked
 * from the machine running the installer (global install vs a transient `npx` cache).
 */

import path from "node:path";

/** True when `p` lives inside the throwaway `_npx` cache that `npx` creates and later deletes. */
export function isTransientNpxPath(p: string): boolean {
  return p.includes(`${path.sep}_npx${path.sep}`) || p.includes("/_npx/");
}

/** Command line a user can run for `island-axi <args>`, given where the installer is running from. */
export function axiCommand(serverEntrypoint: string, args: string): string {
  return isTransientNpxPath(serverEntrypoint)
    ? `npx -y -p island-router-mcp island-axi ${args}`
    : `island-axi ${args}`;
}
