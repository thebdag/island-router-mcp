/**
 * installer/steps/storage.ts — Confined, atomic, idempotent storage for
 * `~/.island-router/devices.json` and `0600` `.env` (REQ-002, REQ-011,
 * REQ-NFR-002, REQ-NFR-003, REQ-ERR-005).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { InventoryError, parseDeviceInventory } from "../../devices.js";
import type { DeviceConfig } from "../../islandSsh.js";
import { resolveLocalPath } from "../../safePath.js";

export interface ExistingConfigState {
  exists: boolean;
  configRoot: string;
  devicesPath: string;
  envPath: string;
  observabilityDir: string;
  existingDevices: DeviceConfig[];
  /** Set when devices.json exists but is unreadable, invalid JSON, or fails validation. */
  inventoryProblem?: InventoryError;
}

export interface AtomicWriteHooks {
  writeFileSync?: typeof fs.writeFileSync;
  renameSync?: typeof fs.renameSync;
}

const SPECIAL_ENV_CHAR_RE = /[!@^&\s#$"`\\;]/;

/**
 * Which program reads the `.env` file back:
 * - `dotenv`: the `dotenv` package (what island-axi and the MCP server use).
 * - `compose`: Docker Compose, which follows shell-like escaping in double quotes.
 */
export type EnvDialect = "dotenv" | "compose";

/** Today's single-quote-or-bare logic, shared by both dialects for quote-free values. */
function formatQuoteFreeValue(value: string): string {
  return SPECIAL_ENV_CHAR_RE.test(value) ? `'${value}'` : value;
}

/**
 * Format an environment variable value safely for `.env` files.
 * Values containing `!`, `@`, `^`, `&`, or whitespace are single-quoted per
 * REQ-011 (docs/prd/guided-installer-prd.md). The `dotenv` dialect (default) picks the quoting
 * style that `dotenv.parse` reads back exactly, and throws when none can.
 */
export function formatEnvValue(value: string, dialect: EnvDialect = "dotenv"): string {
  if (value.includes("\0")) {
    throw new Error("Environment variable value must not contain NUL bytes");
  }
  if (value.length === 0) {
    return "''";
  }
  const hasLineBreak = /[\r\n]/.test(value);

  if (dialect === "compose") {
    if (value.includes("'") || hasLineBreak) {
      const escaped = value
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\$/g, "\\$")
        .replace(/\r/g, "\\r")
        .replace(/\n/g, "\\n");
      return `"${escaped}"`;
    }
    return formatQuoteFreeValue(value);
  }

  if (!value.includes("'") && !hasLineBreak) {
    return formatQuoteFreeValue(value);
  }
  // dotenv expands \n and \r inside double quotes, and nothing else, so this is exact
  // as long as the value has no double quote and no literal backslash-n / backslash-r.
  if (!value.includes('"') && !/\\[nr]/.test(value)) {
    return `"${value.replace(/\r/g, "\\r").replace(/\n/g, "\\n")}"`;
  }
  // Backticks keep everything literal, but cannot hold a line break.
  if (!hasLineBreak && !value.includes("`")) {
    return `\`${value}\``;
  }
  throw new Error(
    "This value mixes ', \" and ` quote characters (or a line break with them), which a .env file cannot store exactly. Use the OS keychain or SSH key login instead.",
  );
}

/**
 * Read one value from a `.env` written with the `compose` dialect, undoing exactly what
 * `formatEnvValue(value, "compose")` did. Returns `undefined` when the key is absent.
 */
export function readComposeEnvValue(envPath: string, key: string): string | undefined {
  const safePath = resolveLocalPath(envPath, ".env path");
  if (!fs.existsSync(safePath)) {
    return undefined;
  }
  for (const line of fs.readFileSync(safePath, "utf8").split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (!match || match[1] !== key) {
      continue;
    }
    const raw = match[2]!.trim();
    if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
      const escapes: Record<string, string> = { n: "\n", r: "\r" };
      return raw.slice(1, -1).replace(/\\(.)/g, (_m, ch: string) => escapes[ch] ?? ch);
    }
    if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
      return raw.slice(1, -1);
    }
    return raw;
  }
  return undefined;
}

/**
 * Check a configuration directory typed at the prompt. It must be inside the home
 * directory, because island-axi and the MCP server only read config from there.
 * Returns an error message, or `undefined` when the path is fine.
 */
export function validateConfigRootInput(value: string, homeDir: string): string | undefined {
  let resolved: string;
  try {
    resolved = resolveLocalPath(value.trim(), "config directory");
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  let home: string;
  try {
    home = fs.realpathSync.native(homeDir);
  } catch {
    home = path.resolve(homeDir);
  }
  const rel = path.relative(home, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return `Configuration directory must be inside your home directory (${home}); island-axi and the MCP server only read config from there.`;
  }
  return undefined;
}

/** Validate and create the configuration root directory with 0700 POSIX mode. */
export function ensureConfigRoot(
  configRoot: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const resolved = resolveLocalPath(configRoot, "config directory");
  fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  if (platform !== "win32") {
    fs.chmodSync(resolved, 0o700);
  }
  return resolved;
}

/**
 * Atomically write `content` to `targetPath` by creating a sibling temporary
 * file and renaming it into place (`REQ-ERR-005`). Cleans up any temp file on error.
 */
export function atomicWriteFileSync(
  targetPath: string,
  content: string,
  options?: {
    mode?: number;
    platform?: NodeJS.Platform;
    hooks?: AtomicWriteHooks;
  },
): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });

  const suffix = `${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = `${targetPath}.${suffix}`;
  const writeFn = options?.hooks?.writeFileSync ?? fs.writeFileSync;
  const renameFn = options?.hooks?.renameSync ?? fs.renameSync;
  const platform = options?.platform ?? process.platform;

  try {
    writeFn(tmpPath, content, {
      encoding: "utf8",
      mode: options?.mode,
    });
    if (options?.mode !== undefined && platform !== "win32") {
      fs.chmodSync(tmpPath, options.mode);
    }
    renameFn(tmpPath, targetPath);
    if (options?.mode !== undefined && platform !== "win32") {
      fs.chmodSync(targetPath, options.mode);
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Best-effort cleanup of temp file
    }
    throw err;
  }
}

/** Sanitize a DeviceConfig so plaintext secrets are never serialized into devices.json. */
export function sanitizeDeviceEntry(device: DeviceConfig): DeviceConfig {
  const sanitized: DeviceConfig = {
    id: device.id,
    host: device.host,
    port: device.port,
    username: device.username,
    authMethod: device.authMethod,
  };
  if (device.authMethod === "key" && device.privateKeyPath) {
    sanitized.privateKeyPath = device.privateKeyPath;
  }
  if (device.hostKeyFingerprint) {
    sanitized.hostKeyFingerprint = device.hostKeyFingerprint;
  }
  if (device.description) {
    sanitized.description = device.description;
  }
  if (device.readOnlyLogin) {
    const login = device.readOnlyLogin;
    sanitized.readOnlyLogin = {
      username: login.username,
      authMethod: login.authMethod,
      ...(login.authMethod === "key" && login.privateKeyPath ? { privateKeyPath: login.privateKeyPath } : {}),
    };
  }
  return sanitized;
}

/**
 * Read existing devices from `devicesPath`.
 * Missing file → `[]`. A file that exists but is unreadable, invalid JSON, or fails
 * the inventory schema throws `InventoryError`, so it is never mistaken for an empty
 * inventory and silently overwritten.
 */
export function readExistingDevices(devicesPath: string): DeviceConfig[] {
  let raw: string;
  try {
    raw = fs.readFileSync(devicesPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return [];
    throw new InventoryError(devicesPath, [`cannot read file (${code ?? "read failed"})`]);
  }
  return parseDeviceInventory(raw, devicesPath);
}

const MAX_BACKUP_ATTEMPTS = 100;

function backupTimestamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/**
 * Move an unusable `devices.json` aside to `devices.json.corrupt-<UTC time>` (never
 * overwriting an earlier backup) and return the backup path. Nothing is deleted.
 */
export function backupCorruptInventory(devicesPath: string, now: Date = new Date()): string {
  const safePath = resolveLocalPath(devicesPath, "devices.json path");
  const base = `${safePath}.corrupt-${backupTimestamp(now)}`;
  for (let attempt = 1; attempt <= MAX_BACKUP_ATTEMPTS; attempt += 1) {
    const target = attempt === 1 ? base : `${base}-${attempt}`;
    try {
      // COPYFILE_EXCL fails if the name is taken, so an earlier backup is never replaced
      // (no check-then-rename race).
      fs.copyFileSync(safePath, target, fs.constants.COPYFILE_EXCL);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
    fs.unlinkSync(safePath);
    return target;
  }
  throw new Error(`Could not pick a free backup name for ${safePath} (tried ${MAX_BACKUP_ATTEMPTS})`);
}

/** Detect pre-existing installer configuration under `configRoot` (REQ-NFR-002). */
export function detectExistingConfig(configRoot: string): ExistingConfigState {
  const resolved = resolveLocalPath(configRoot, "config directory");
  const devicesPath = path.join(resolved, "devices.json");
  const envPath = path.join(resolved, ".env");
  const observabilityDir = path.join(resolved, "observability");
  const exists = fs.existsSync(devicesPath) || fs.existsSync(envPath);
  let existingDevices: DeviceConfig[] = [];
  let inventoryProblem: InventoryError | undefined;
  try {
    existingDevices = readExistingDevices(devicesPath);
  } catch (err) {
    if (!(err instanceof InventoryError)) throw err;
    inventoryProblem = err;
  }

  return {
    exists,
    configRoot: resolved,
    devicesPath,
    envPath,
    observabilityDir,
    existingDevices,
    ...(inventoryProblem ? { inventoryProblem } : {}),
  };
}

/**
 * Idempotently upsert a device entry into `<configRoot>/devices.json`, making it the first (default) entry.
 * Throws `InventoryError` (and writes nothing) when the existing file is unusable.
 */
export function upsertDeviceInventory(
  devicesPath: string,
  device: DeviceConfig,
  platform: NodeJS.Platform = process.platform,
  options: { replaceId?: string } = {},
): DeviceConfig[] {
  const safePath = resolveLocalPath(devicesPath, "devices.json path");
  const clean = sanitizeDeviceEntry(device);
  const existing = readExistingDevices(safePath);

  // The router just set up goes first so it becomes the default device.
  // `replaceId` drops the entry it replaces (a router renamed while updating it).
  const next: DeviceConfig[] = [
    clean,
    ...existing
      .filter((item) => item.id !== clean.id && item.id !== options.replaceId)
      .map(sanitizeDeviceEntry),
  ];

  atomicWriteFileSync(safePath, `${JSON.stringify(next, null, 2)}\n`, { platform });
  return next;
}

/**
 * Idempotently upsert key/value pairs in `<configRoot>/.env` with 0600 permissions.
 * Preserves unrelated keys and comments without duplicating keys on re-runs.
 */
export function upsertEnvFile(
  envPath: string,
  updates: Record<string, string | null | undefined>,
  platform: NodeJS.Platform = process.platform,
  dialect: EnvDialect = "dotenv",
): void {
  const safePath = resolveLocalPath(envPath, ".env path");
  const existingContent = fs.existsSync(safePath) ? fs.readFileSync(safePath, "utf8") : "";
  const lines = existingContent.length > 0 ? existingContent.split(/\r?\n/) : [];
  // Remove trailing empty line from split so we control final newline cleanly
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  const pendingKeys = new Map<string, string | null>();
  for (const [key, val] of Object.entries(updates)) {
    if (val !== undefined) {
      pendingKeys.set(key, val);
    }
  }

  const seen = new Set<string>();
  const outputLines: string[] = [];

  for (const line of lines) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (!match) {
      outputLines.push(line);
      continue;
    }
    const key = match[1]!;
    if (seen.has(key)) {
      // Deduplicate any previously duplicated key
      continue;
    }
    seen.add(key);

    if (!pendingKeys.has(key)) {
      outputLines.push(line);
      continue;
    }

    const nextVal = pendingKeys.get(key);
    pendingKeys.delete(key);
    if (nextVal !== null && nextVal !== undefined) {
      outputLines.push(`${key}=${formatEnvValue(nextVal, dialect)}`);
    }
  }

  for (const [key, val] of pendingKeys.entries()) {
    if (val !== null) {
      outputLines.push(`${key}=${formatEnvValue(val, dialect)}`);
    }
  }

  const serialized = `${outputLines.join("\n")}\n`;
  atomicWriteFileSync(safePath, serialized, { mode: 0o600, platform });
}

/** Remove prior installer artifacts inside `configRoot` for a Fresh Reset run. */
export function resetConfigRoot(configRoot: string): void {
  const resolved = resolveLocalPath(configRoot, "config directory");
  for (const target of ["devices.json", ".env", "observability"]) {
    const full = path.join(resolved, target);
    if (fs.existsSync(full)) {
      fs.rmSync(full, { recursive: true, force: true });
    }
  }
}
