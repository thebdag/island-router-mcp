/**
 * installer/steps/aiClients.ts — Auto-detect Cursor, Claude Desktop, Claude Code, and
 * Antigravity MCP configurations, create timestamped backups, merge non-destructively, and
 * degrade gracefully on malformed JSON (REQ-013, REQ-014, REQ-ERR-004, REQ-ERR-005).
 *
 * Claude Code is registered through its own `claude mcp add-json` CLI instead of editing
 * `~/.claude.json`, because a running Claude Code session rewrites that file and could
 * overwrite a direct edit.
 */

import fs from "node:fs";
import path from "node:path";
import { isTransientNpxPath } from "../axiCommand.js";
import { unwrapPrompt, type ExecAdapter, type InstallerDeps } from "../prompts.js";
import { atomicWriteFileSync } from "./storage.js";

export type AiHostId = "cursor" | "claude-desktop" | "claude-code" | "antigravity";

/** Server name used in every AI host config. */
export const MCP_SERVER_NAME = "island-router-mcp";

export interface DetectedAiHost {
  id: AiHostId;
  name: string;
  configPath: string;
  /** `claudeCli` hosts are registered with `claude mcp add-json`, not a file edit. */
  schema: "mcpServers" | "topLevel" | "claudeCli";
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
  /** `manual`: could not register automatically; `manualSnippet` holds the command to run. */
  status: "configured" | "skipped" | "malformed" | "manual";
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

/** Resolve host config paths for Cursor, Claude Desktop, Claude Code, and Antigravity. */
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
  // Claude Code keeps its config in ~/.claude.json, or in $CLAUDE_CONFIG_DIR when set.
  const claudeCodeDir = env["CLAUDE_CONFIG_DIR"] || path.join(homeDir, ".claude");
  const claudeCodePath = env["CLAUDE_CONFIG_DIR"]
    ? path.join(env["CLAUDE_CONFIG_DIR"], ".claude.json")
    : path.join(homeDir, ".claude.json");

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
      id: "claude-code",
      name: "Claude Code",
      configPath: claudeCodePath,
      schema: "claudeCli",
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
      host.schema === "claudeCli"
        ? // The parent of ~/.claude.json is the home directory, so look for Claude Code's own files.
          fs.existsSync(host.configPath) || fs.existsSync(claudeCodeDir)
        : fs.existsSync(host.configPath) || fs.existsSync(path.dirname(host.configPath)),
  }));
}

/** Build the MCP server definition pointing at the resolved inventory & entrypoint. */
export function buildMcpServerEntry(
  serverEntrypoint: string,
  devicesPath: string,
): McpServerEntry {
  if (isTransientNpxPath(serverEntrypoint)) {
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
      ? { mcpServers: { [MCP_SERVER_NAME]: entry } }
      : { [MCP_SERVER_NAME]: entry };
  return JSON.stringify(payload, null, 2);
}

/** Arguments for `claude mcp add-json --scope user island-router-mcp <json>`. */
export function buildClaudeCodeAddArgs(entry: McpServerEntry): string[] {
  return [
    "mcp",
    "add-json",
    "--scope",
    "user",
    MCP_SERVER_NAME,
    JSON.stringify({ type: "stdio", ...entry }),
  ];
}

/** Copy-ready shell command for registering with Claude Code by hand. */
export function formatClaudeCodeCommand(entry: McpServerEntry): string {
  const args = buildClaudeCodeAddArgs(entry);
  const json = args.pop() ?? "";
  // Single-quote the JSON for POSIX shells; escape any embedded single quote.
  return ["claude", ...args, `'${json.replace(/'/g, "'\\''")}'`].join(" ");
}

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/)[0] ?? "";
}

/**
 * Register the server with Claude Code (user scope, so every project sees it).
 * Removes any earlier registration first so re-runs stay idempotent.
 */
export async function registerClaudeCode(
  host: DetectedAiHost,
  entry: McpServerEntry,
  exec: ExecAdapter,
): Promise<AiClientPatchResult> {
  const base = { id: host.id, name: host.name, configPath: host.configPath };
  const manualSnippet = formatClaudeCodeCommand(entry);

  // "Not found" from remove is expected on a first install and is ignored.
  const removed = await exec.exec("claude", ["mcp", "remove", "--scope", "user", MCP_SERVER_NAME], {
    timeoutMs: 30_000,
  });
  if (/\bENOENT\b/.test(removed.stderr)) {
    return { ...base, status: "manual", error: "the `claude` command is not on PATH", manualSnippet };
  }

  const added = await exec.exec("claude", buildClaudeCodeAddArgs(entry), { timeoutMs: 30_000 });
  if (added.exitCode !== 0) {
    const reason = firstLine(added.stderr) || `claude exited with code ${added.exitCode}`;
    // A successful remove followed by a failed add leaves the user with no registration at all.
    const removedEarlier =
      removed.exitCode === 0
        ? "; the earlier island-router-mcp registration was removed, so run the command below to add it back"
        : "";
    return {
      ...base,
      status: "manual",
      error: `${reason}${removedEarlier}`,
      manualSnippet,
    };
  }
  return { ...base, status: "configured" };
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
  const { configPath } = host;
  if (host.schema === "claudeCli") {
    throw new Error(`${host.name} is registered with registerClaudeCode, not a file edit`);
  }
  const schema = host.schema;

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
      ? { mcpServers: { [MCP_SERVER_NAME]: entry } }
      : { [MCP_SERVER_NAME]: entry };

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
  /** Called as soon as each host is registered, so a cancel mid-step still lists it. */
  onChange?: (what: string) => void,
): Promise<AiClientPatchResult[]> {
  const { prompts, homeDir, platform, env, now, serverEntrypoint, exec } = deps;

  const spin = prompts.spinner();
  spin.start("Detecting installed AI hosts (Cursor, Claude Desktop, Claude Code, Antigravity)...");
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

    let res: AiClientPatchResult;
    if (host.schema === "claudeCli") {
      res = await registerClaudeCode(host, entry, exec);
    } else {
      try {
        res = patchAiHostConfig(host, entry, { now: now(), platform });
      } catch (err) {
        // One unwritable host (permissions, a file where a folder should be) must not stop the rest.
        res = {
          id: host.id,
          name: host.name,
          configPath: host.configPath,
          status: "manual",
          error: err instanceof Error ? err.message : String(err),
          manualSnippet: formatManualSnippet(host.schema, entry),
        };
      }
    }
    results.push(res);
    if (res.status === "configured") {
      onChange?.(`Registered island-router-mcp in ${res.name}`);
    }

    if (res.status === "configured" && host.schema === "claudeCli") {
      prompts.success(`Configured ${res.name} (user scope, via \`claude mcp add-json\`)`);
    } else if (res.status === "configured") {
      const backupSuffix = res.backupPath ? ` (backup: ${res.backupPath})` : "";
      prompts.success(`Configured ${res.name} at ${res.configPath}${backupSuffix}`);
    } else if (res.status === "manual") {
      prompts.warn(`Could not register ${res.name} automatically: ${res.error}.`);
      if (res.manualSnippet) {
        prompts.note(
          res.manualSnippet,
          host.schema === "claudeCli"
            ? `Run this to add island-router-mcp to ${res.name}`
            : `Add this to ${res.configPath} by hand`,
        );
      }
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
