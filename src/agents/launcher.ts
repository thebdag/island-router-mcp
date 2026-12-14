#!/usr/bin/env node
/**
 * `island-agent` — starts the optional Google ADK workflows (fleet audit, firmware preflight).
 *
 * `@google/adk` is an optional peer dependency, so a plain `npm install island-router-mcp`
 * does not include it. This launcher checks for it first and, when it is missing, prints
 * how to install it instead of crashing with a module-not-found stack trace.
 */

import fs from "node:fs";
import { fileURLToPath } from "node:url";

export const ADK_PACKAGE = "@google/adk";

export const ADK_INSTALL_HELP = `island-agent needs the optional package ${ADK_PACKAGE}, which is not installed.

Install it next to island-router-mcp, then run island-agent again:
  Global install:  npm install -g island-router-mcp ${ADK_PACKAGE}
  One-off (npx):   npx -p island-router-mcp -p ${ADK_PACKAGE} island-agent fleet-audit --demo-healthy
  In a project:    npm install island-router-mcp ${ADK_PACKAGE}
`;

/** True when `err` says `@google/adk` itself (not one of its dependencies) could not be found. */
export function isMissingAdk(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code !== "ERR_MODULE_NOT_FOUND" && code !== "MODULE_NOT_FOUND") return false;
  const message = err instanceof Error ? err.message : String(err);
  return message.includes(`'${ADK_PACKAGE}'`) || message.includes(`"${ADK_PACKAGE}"`);
}

async function main(): Promise<void> {
  try {
    await import(ADK_PACKAGE);
  } catch (err) {
    if (isMissingAdk(err)) {
      process.stderr.write(ADK_INSTALL_HELP);
      process.exitCode = 3;
      return;
    }
    throw err;
  }
  const { runAgentCli } = await import("./cli.js");
  await runAgentCli(process.argv.slice(2));
}

/** npm links bins through a symlink (or a .cmd shim on Windows); compare real paths. */
function isEntrypoint(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return fs.realpathSync(script) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  await main();
}
