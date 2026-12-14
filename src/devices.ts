/**
 * devices.ts — Shared Island Router device inventory loading.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";
import { z } from "zod";
import type { DeviceConfig } from "./islandSsh.js";
import { PathAccessError, resolveLocalPath } from "./safePath.js";

/** Default persistent configuration root created by the guided installer. */
export function getDefaultConfigRoot(): string {
  return path.join(os.homedir(), ".island-router");
}

/**
 * Load `.env` from cwd first, then the `.env` next to `ISLAND_DEVICE_INVENTORY` (when set),
 * then fall back to `~/.island-router/.env`.
 * Existing process environment variables and earlier files take precedence.
 */
export function loadDefaultEnv(): void {
  const cwdEnv = path.resolve(".env");
  if (fs.existsSync(cwdEnv)) {
    dotenv.config({ path: cwdEnv, quiet: true });
  }
  const homeEnv = path.join(getDefaultConfigRoot(), ".env");
  const inventory = process.env["ISLAND_DEVICE_INVENTORY"];
  if (inventory) {
    try {
      const invEnv = path.join(path.dirname(resolveLocalPath(inventory, "inventory path")), ".env");
      if (invEnv !== cwdEnv && invEnv !== homeEnv && fs.existsSync(invEnv)) {
        dotenv.config({ path: invEnv, quiet: true });
      }
    } catch (err) {
      if (!(err instanceof PathAccessError)) throw err;
    }
  }
  if (homeEnv !== cwdEnv && fs.existsSync(homeEnv)) {
    dotenv.config({ path: homeEnv, quiet: true });
  }
}

export function resolveInventoryPath(inventoryPath?: string): string {
  const explicit = inventoryPath ?? process.env["ISLAND_DEVICE_INVENTORY"];
  if (explicit) {
    const resolved = resolveLocalPath(explicit, "inventory path");
    if (!resolved.endsWith(".json")) {
      throw new PathAccessError("inventory path must be a .json file");
    }
    return resolved;
  }

  const cwdInventory = resolveLocalPath("devices.json", "inventory path");
  if (fs.existsSync(cwdInventory)) {
    return cwdInventory;
  }

  const homeInventory = path.join(getDefaultConfigRoot(), "devices.json");
  if (fs.existsSync(homeInventory)) {
    return resolveLocalPath(homeInventory, "inventory path");
  }

  return cwdInventory;
}

function readInventory(filePath: string): string {
  // filePath is already confined to the cwd or home directory.
  // nosec
  return fs.readFileSync(filePath, "utf8");
}

// ─── Schema ──────────────────────────────────────────────────────────────────

// `\s` already covers \t \n \v \f \r, so the control ranges skip \x09-\x0d.
// eslint-disable-next-line no-control-regex
const NO_SPACE_OR_CONTROL = /^[^\s\x00-\x08\x0e-\x1f\x7f]+$/;

export const DeviceConfigSchema = z.object({
  id: z.string().trim().min(1, "must be a non-empty string"),
  host: z
    .string()
    .trim()
    .min(1, "must be a non-empty hostname or IP address")
    .regex(NO_SPACE_OR_CONTROL, "must not contain spaces or control characters"),
  port: z
    .number({ error: "must be a number" })
    .int("must be a whole number")
    .min(1, "must be between 1 and 65535")
    .max(65535, "must be between 1 and 65535")
    .default(22),
  username: z
    .string()
    .min(1, "must be a non-empty string")
    .regex(NO_SPACE_OR_CONTROL, "must not contain spaces or control characters"),
  authMethod: z.enum(["password", "key"], { error: 'must be "password" or "key"' }),
  privateKeyPath: z.string().min(1, "must be a non-empty path").optional(),
  hostKeyFingerprint: z.string().min(1, "must be a non-empty fingerprint").optional(),
  description: z.string().optional(),
  readOnlyLogin: z
    .object(
      {
        username: z
          .string()
          .min(1, "must be a non-empty string")
          .regex(NO_SPACE_OR_CONTROL, "must not contain spaces or control characters")
          .default("user"),
        authMethod: z
          .enum(["password", "key"], { error: 'must be "password" or "key"' })
          .default("password"),
        privateKeyPath: z.string().min(1, "must be a non-empty path").optional(),
      },
      { error: 'must be an object like { "username": "user", "authMethod": "password" }' },
    )
    .optional(),
});

interface DuplicateId {
  index: number;
  id: string;
  firstIndex: number;
}

/** Find entries whose (trimmed) `id` repeats an earlier entry's id. */
function findDuplicateIds(items: readonly unknown[]): DuplicateId[] {
  const firstIndex = new Map<string, number>();
  const duplicates: DuplicateId[] = [];
  items.forEach((item, index) => {
    const raw = (item as { id?: unknown } | null)?.id;
    if (typeof raw !== "string" || raw.trim() === "") return;
    const id = raw.trim();
    const seen = firstIndex.get(id);
    if (seen === undefined) {
      firstIndex.set(id, index);
    } else {
      duplicates.push({ index, id, firstIndex: seen });
    }
  });
  return duplicates;
}

function duplicateMessage(dup: DuplicateId): string {
  return `duplicate id '${dup.id}' (also used by entry ${dup.firstIndex})`;
}

export const DeviceInventorySchema = z
  .array(DeviceConfigSchema, { error: "must be a JSON array of device objects" })
  .superRefine((devices, ctx) => {
    for (const dup of findDuplicateIds(devices)) {
      ctx.addIssue({ code: "custom", path: [dup.index, "id"], message: duplicateMessage(dup) });
    }
  });

/** `devices.json` exists but cannot be read, is not valid JSON, or fails the schema. */
export class InventoryError extends Error {
  readonly path: string;
  readonly issues: readonly string[];

  constructor(filePath: string, issues: readonly string[]) {
    super(
      `Invalid device inventory '${filePath}': ${issues.join("; ")}. ` +
        "Fix the file (see devices.example.json) or remove it to use the ROUTER_IP / ROUTER_USER env fallback.",
    );
    this.name = "InventoryError";
    this.path = filePath;
    this.issues = [...issues];
  }
}

function formatIssuePath(issuePath: readonly PropertyKey[]): string {
  let out = "";
  for (const part of issuePath) {
    if (typeof part === "number") {
      out += `[${part}]`;
    } else {
      const separator = out ? "." : "";
      out += `${separator}${String(part)}`;
    }
  }
  return out || "(root)";
}

/** Describe a JSON syntax error by position only: V8 messages quote file content (maybe secrets). */
function describeJsonError(raw: string, err: unknown): string {
  const message = err instanceof Error ? err.message : "";
  const lineCol = /line (\d+) column (\d+)/.exec(message);
  if (lineCol) return `invalid JSON at line ${lineCol[1]}, column ${lineCol[2]}`;
  const position = /position (\d+)/.exec(message);
  if (position) {
    const offset = Number(position[1]);
    const before = raw.slice(0, offset);
    const line = before.split("\n").length;
    const column = offset - before.lastIndexOf("\n");
    return `invalid JSON at line ${line}, column ${column}`;
  }
  return "invalid JSON (check for trailing commas, comments, or unquoted keys)";
}

/** Parse and validate inventory text. Throws `InventoryError` naming the file and every issue. */
export function parseDeviceInventory(raw: string, filePath: string): DeviceConfig[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new InventoryError(filePath, [describeJsonError(raw, err)]);
  }

  const result = DeviceInventorySchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues.map(
      (issue) => `${formatIssuePath(issue.path)}: ${issue.message}`,
    );
    // Zod skips the array-level duplicate check when an entry is invalid; report duplicates anyway.
    if (Array.isArray(parsed)) {
      for (const dup of findDuplicateIds(parsed)) {
        const issue = `[${dup.index}].id: ${duplicateMessage(dup)}`;
        if (!issues.includes(issue)) issues.push(issue);
      }
    }
    throw new InventoryError(filePath, issues);
  }
  return result.data as DeviceConfig[];
}

/** The single env-based device used when no inventory file exists. */
export function defaultDeviceFromEnv(env: NodeJS.ProcessEnv = process.env): DeviceConfig {
  const device: DeviceConfig = {
    id: env["ISLAND_DEVICE_ID"] ?? "island-default",
    host: env["ROUTER_IP"] ?? env["ROUTER_HOST"] ?? "192.168.2.1", // NOSONAR
    port: Number.parseInt(env["ROUTER_PORT"] ?? "22", 10),
    username: env["ROUTER_USER"] ?? "admin",
    authMethod: "password" as const,
    description: "Default Island Router (from env)",
  };
  // ROUTER_READ_USER / ROUTER_READ_PASS turn on the read-only login for reads.
  if (env["ROUTER_READ_USER"] || env["ROUTER_READ_PASS"]) {
    device.readOnlyLogin = { username: env["ROUTER_READ_USER"] || "user", authMethod: "password" };
  }
  return device;
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

/**
 * Load and validate `devices.json`.
 * - File missing (ENOENT): one env-based default device.
 * - File present but unreadable, invalid JSON, or failing the schema: throws `InventoryError`.
 */
export function loadDevices(inventoryPath?: string): DeviceConfig[] {
  const filePath = resolveInventoryPath(inventoryPath);

  let raw: string;
  try {
    raw = readInventory(filePath);
  } catch (err) {
    if (errorCode(err) === "ENOENT") {
      return [defaultDeviceFromEnv()];
    }
    throw new InventoryError(filePath, [
      `cannot read file (${errorCode(err) ?? (err instanceof Error ? err.message : String(err))})`,
    ]);
  }
  return parseDeviceInventory(raw, filePath);
}

export interface InventoryLoader {
  /** Current devices; re-reads the file only when it changed since the last call. */
  (): DeviceConfig[];
  /** Path the last call resolved (for banners and messages). */
  readonly lastPath: string | undefined;
  /** True when the last call used the env fallback (no inventory file). */
  readonly usingEnvFallback: boolean;
}

/**
 * Inventory loader for long-running processes (the MCP server): each call checks
 * the file's mtime/size/inode and reloads only when it changed, so edits to
 * devices.json apply without a restart. A broken edit throws on every call until
 * it is fixed; nothing invalid is cached.
 */
export function createInventoryLoader(inventoryPath?: string): InventoryLoader {
  let cache: { key: string; devices: DeviceConfig[] } | undefined;
  let lastPath: string | undefined;
  let usingEnvFallback = false;

  const load = (): DeviceConfig[] => {
    const filePath = resolveInventoryPath(inventoryPath);
    lastPath = filePath;

    let key: string;
    try {
      const stat = fs.statSync(filePath);
      key = `${filePath}|${stat.mtimeMs}|${stat.size}|${stat.ino}`;
    } catch (err) {
      if (errorCode(err) !== "ENOENT") {
        throw new InventoryError(filePath, [`cannot read file (${errorCode(err) ?? "stat failed"})`]);
      }
      key = `${filePath}|missing`;
    }

    if (cache?.key === key) return cache.devices;

    const devices = loadDevices(filePath);
    usingEnvFallback = key.endsWith("|missing");
    cache = { key, devices };
    return devices;
  };

  Object.defineProperties(load, {
    lastPath: { get: () => lastPath },
    usingEnvFallback: { get: () => usingEnvFallback },
  });
  return load as InventoryLoader;
}

export function getDeviceOrThrow(devices: DeviceConfig[], deviceId: string): DeviceConfig {
  const dev = devices.find((d) => d.id === deviceId);
  if (!dev) {
    const available = devices.map((d) => d.id).join(", ") || "(none)";
    throw new Error(`Unknown device_id '${deviceId}'. Available: ${available}`);
  }
  return dev;
}

/** Resolve `--device` flag or fall back to first inventory entry. */
export function resolveDevice(
  devices: DeviceConfig[],
  deviceId?: string,
): DeviceConfig {
  if (deviceId) return getDeviceOrThrow(devices, deviceId);
  if (devices.length === 0) {
    throw new Error(
      "No devices configured. Create devices.json or set ROUTER_IP / ROUTER_PASS.",
    );
  }
  return devices[0]!;
}
