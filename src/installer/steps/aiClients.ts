/**
 * installer/steps/aiClients.ts — Auto-detect Cursor, Claude Desktop, and Antigravity
 * MCP configurations, create timestamped backups, merge non-destructively, and degrade
 * gracefully on malformed JSON (REQ-013, REQ-014, REQ-ERR-004, REQ-ERR-005).
 */

import fs from "node:fs";
import path from "node:path";
import { unwrapPrompt, type InstallerDeps } from "../prompts.js";
import { atomicWriteFileSync } from "./storage.js";

export type AiHostId = "cursor" | "claude-desktop" | "antigravity";

export interface DetectedAiHost {
  id: AiHostId;
  name: string;
  configPath: string;
  schema: "mcpServers" | "topLevel";
  detected: boolean;
}

export interface McpServerEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface AiClientPatchResult {
  id: AiHostId;
  name: string;
  configPath: string;
  status: "configured" | "skipped" | "malformed";
  backupPath?: string;
  error?: string;
  manualSnippet?: string;
}

/** Format an ISO compact UTC timestamp suitable for `.bak.<timestamp>` filenames. */
export function formatCompactTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}` +
    `${pad(date.getUTCMonth() + 1)}` +
    `${pad(date.getUTCDate())}T` +
    `${pad(date.getUTCHours())}` +
    `${pad(date.getUTCMinutes())}` +
    `${pad(date.getUTCSeconds())}Z`
  );
}

/** Resolve host config paths for Cursor, Claude Desktop, and Antigravity. */
export function detectAiHosts(
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): DetectedAiHost[] {
  const cursorPath = path.join(homeDir, ".cursor", "mcp.json");

  let claudePath: string;
  if (platform === "darwin") {
    claudePath = path.join(
      homeDir,
      "Library",
      "Application Support",
      "Claude",
      "claude_desktop_config.json",
    );
  } else if (platform === "win32") {
    const appData = env["APPDATA"] || path.join(homeDir, "AppData", "Roaming");
    claudePath = path.join(appData, "Claude", "claude_desktop_config.json");
  } else {
    claudePath = path.join(homeDir, ".config", "Claude", "claude_desktop_config.json");
  }

  const antigravityPath = path.join(homeDir, ".gemini", "antigravity", "mcp_config.json");

  const candidates: Array<Omit<DetectedAiHost, "detected">> = [
    {
      id: "cursor",
      name: "Cursor",
      configPath: cursorPath,
      schema: "mcpServers",
    },
    {
      id: "claude-desktop",
      name: "Claude Desktop",
      configPath: claudePath,
      schema: "mcpServers",
    },
    {
      id: "antigravity",
      name: "Antigravity",
      configPath: antigravityPath,
      schema: "topLevel",
    },
  ];

  return candidates.map((host) => ({
    ...host,
    detected:
      fs.existsSync(host.configPath) || fs.existsSync(path.dirname(host.configPath)),
  }));
}

/** Build the MCP server definition pointing at the resolved inventory & entrypoint. */
export function buildMcpServerEntry(
  serverEntrypoint: string,
  devicesPath: string,
): McpServerEntry {
  const isTransientNpx =
    serverEntrypoint.includes(`${path.sep}_npx${path.sep}`) ||
    serverEntrypoint.includes("/_npx/");

  if (isTransientNpx) {
    return {
      command: "npx",
      args: ["-y", "-p", "island-router-mcp", "island-mcp-server"],
      env: {
        ISLAND_DEVICE_INVENTORY: devicesPath,
      },
    };
  }

  return {
    command: "node",
    args: [serverEntrypoint],
    env: {
      ISLAND_DEVICE_INVENTORY: devicesPath,
    },
  };
}

/** Format a copy-ready JSON snippet for manual insertion when a host file is malformed. */
export function formatManualSnippet(
  schema: "mcpServers" | "topLevel",
  entry: McpServerEntry,
): string {
  const payload =
    schema === "mcpServers"
      ? { mcpServers: { "island-router-mcp": entry } }
      : { "island-router-mcp": entry };
  return JSON.stringify(payload, null, 2);
}

/**
 * Backup and merge `"island-router-mcp"` into a single AI host config file.
 * Leaves malformed JSON untouched and returns a manual repair snippet (`REQ-ERR-004`).
 */
export function patchAiHostConfig(
  host: DetectedAiHost,
  entry: McpServerEntry,
  options: { now: Date; platform: NodeJS.Platform },
): AiClientPatchResult {
  const { configPath, schema } = host;

  if (fs.existsSync(configPath)) {
    const rawBytes = fs.readFileSync(configPath);
    const rawText = rawBytes.toString("utf8");

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      const parseMsg = err instanceof Error ? err.message : String(err);
      return {
        id: host.id,
        name: host.name,
        configPath,
        status: "malformed",
        error: parseMsg,
        manualSnippet: formatManualSnippet(schema, entry),
      };
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        id: host.id,
        name: host.name,
        configPath,
        status: "malformed",
        error: "Top-level JSON value must be an object",
        manualSnippet: formatManualSnippet(schema, entry),
      };
    }

    const root = { ...(parsed as Record<string, unknown>) };
    if (schema === "mcpServers") {
      const existingServers = root["mcpServers"];
      if (
        existingServers !== undefined &&
        (!existingServers || typeof existingServers !== "object" || Array.isArray(existingServers))
      ) {
        return {
          id: host.id,
          name: host.name,
          configPath,
          status: "malformed",
          error: "'mcpServers' field must be a JSON object",
          manualSnippet: formatManualSnippet(schema, entry),
        };
      }
      root["mcpServers"] = {
        ...((existingServers as Record<string, unknown> | undefined) ?? {}),
        "island-router-mcp": entry,
      };
    } else {
      root["island-router-mcp"] = entry;
    }

    const backupPath = `${configPath}.bak.${formatCompactTimestamp(options.now)}`;
    fs.writeFileSync(backupPath, rawBytes);

    atomicWriteFileSync(configPath, `${JSON.stringify(root, null, 2)}\n`, {
      platform: options.platform,
    });

    return {
      id: host.id,
      name: host.name,
      configPath,
      status: "configured",
      backupPath,
    };
  }

  // Fresh file creation
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const freshPayload =
    schema === "mcpServers"
      ? { mcpServers: { "island-router-mcp": entry } }
      : { "island-router-mcp": entry };

  atomicWriteFileSync(configPath, `${JSON.stringify(freshPayload, null, 2)}\n`, {
    platform: options.platform,
  });

  return {
    id: host.id,
    name: host.name,
    configPath,
    status: "configured",
  };
}

/** Run the interactive AI client detection and MCP registration step. */
export async function runAiClientsStep(
  deps: InstallerDeps,
  devicesPath: string,
): Promise<AiClientPatchResult[]> {
  const { prompts, homeDir, platform, env, now, serverEntrypoint } = deps;

  const spin = prompts.spinner();
  spin.start("Detecting installed AI hosts (Cursor, Claude Desktop, Antigravity)...");
  const hosts = detectAiHosts(homeDir, platform, env);
  const detectedHosts = hosts.filter((h) => h.detected);
  spin.stop(
    detectedHosts.length > 0
      ? `Detected ${detectedHosts.map((h) => h.name).join(", ")}`
      : "No pre-existing AI host directories detected (you can still create configs)",
    "pass",
  );

  const selectedIds = unwrapPrompt(
    prompts,
    await prompts.multiselect<AiHostId>({
      message: "Select AI hosts to register island-mcp-server (Space to toggle, Enter to confirm)",
      required: false,
      initialValues: detectedHosts.map((h) => h.id),
      options: hosts.map((h) => ({
        value: h.id,
        label: h.name,
        hint: `${h.detected ? "detected" : "not detected"} — ${h.configPath}`,
      })),
    }),
  );

  const entry = buildMcpServerEntry(serverEntrypoint, devicesPath);
  const results: AiClientPatchResult[] = [];

  for (const host of hosts) {
    if (!selectedIds.includes(host.id)) {
      results.push({
        id: host.id,
        name: host.name,
        configPath: host.configPath,
        status: "skipped",
      });
      continue;
    }

    const res = patchAiHostConfig(host, entry, {
      now: now(),
      platform,
    });
    results.push(res);

    if (res.status === "configured") {
      const backupSuffix = res.backupPath ? ` (backup: ${res.backupPath})` : "";
      prompts.success(`Configured ${res.name} at ${res.configPath}${backupSuffix}`);
    } else if (res.status === "malformed") {
      prompts.warn(
        `Skipped ${res.name}: malformed JSON in ${res.configPath} (${res.error}). File was left unmodified.`,
      );
      if (res.manualSnippet) {
        prompts.note(res.manualSnippet, `Manual snippet for ${res.name}`);
      }
    }
  }

  return results;
}
