#!/usr/bin/env node
/**
 * server.ts — Thin MCP adapter over the Island Router core.
 *
 * Prefer `island-axi` for agent shell workflows. This server exists for
 * MCP-only hosts and shares the same action core as the AXI CLI.
 *
 * Meta-tools (registered in mcpServer.ts):
 *   island_list_devices | island_actions | island_query | island_configure
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createInventoryLoader, loadDefaultEnv } from "./devices.js";
import {
  closeAllSessions,
  configureRouterLock,
  configureSessionPool,
  describeAuditDestination,
  isReadOnlyMode,
  sessionPoolEnabledFromEnv,
} from "./core/index.js";
import { createIslandMcpServer } from "./mcpServer.js";

loadDefaultEnv();

function readPackageVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(path.join(here, "../package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "0.8.0";
  } catch {
    return "0.8.0";
  }
}

const serverVersion = readPackageVersion();

// Re-reads devices.json when it changes, so inventory edits apply without a restart.
const loadInventory = createInventoryLoader();
let deviceSummary: string;
try {
  deviceSummary = `${loadInventory().length} device(s)`;
  if (loadInventory.usingEnvFallback) {
    process.stderr.write(
      `[island-mcp] No devices.json at '${loadInventory.lastPath ?? "devices.json"}', using env-based default\n`,
    );
  }
} catch (err) {
  deviceSummary = "an invalid inventory";
  process.stderr.write(
    `[island-mcp] ${err instanceof Error ? err.message : String(err)} Tool calls will report this until the file is fixed.\n`,
  );
}

const server = createIslandMcpServer({ version: serverVersion, getDevices: loadInventory });

// The MCP server is long-running, so reuse idle SSH sessions (ISLAND_SSH_POOL=off disables).
const sshPoolEnabled = sessionPoolEnabledFromEnv();
configureSessionPool({ enabled: sshPoolEnabled });
configureRouterLock({ owner: "island-mcp-server" });

let shutdownStarted = false;

function handleShutdown(): void {
  if (shutdownStarted) return;
  shutdownStarted = true;
  closeAllSessions();
  process.exit(0);
}

process.once("SIGINT", handleShutdown);
process.once("SIGTERM", handleShutdown);
// MCP host closed stdio: drop pooled SSH sessions so the process can exit promptly.
process.stdin.once("end", handleShutdown);

process.stderr.write(
  `[island-mcp] Starting v${serverVersion} (core + thin MCP adapter) with ${deviceSummary}\n`,
);
if (isReadOnlyMode()) {
  process.stderr.write(
    "[island-mcp] READ-ONLY mode (ISLAND_READ_ONLY): island_configure refuses every write\n",
  );
}
process.stderr.write(
  `[island-mcp] SSH session pool: ${sshPoolEnabled ? "on (30s idle)" : "off"} · audit log: ${describeAuditDestination()}\n`,
);

const transport = new StdioServerTransport();
await server.connect(transport);
