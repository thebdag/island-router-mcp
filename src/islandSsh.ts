/**
 * islandSsh.ts — Interactive shell SSH client for the Island Router CLI.
 *
 * The Island Router uses a stateful interactive CLI that requires an interactive
 * shell session (ssh2 `shell()`) — NOT `exec()` — to maintain session state
 * (such as `terminal length 0`, global prompt commands, and `interface <name>` → `end`
 * context transitions; Island Router is not Cisco IOS and never uses `configure terminal`).
 *
 * This module mirrors the proven approach from the Python paramiko client
 * (`island_router.py`) but implemented in TypeScript with the ssh2 library.
 */

import { Client, type ClientChannel, type ConnectConfig } from "ssh2";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  getDefaultSecretStore,
  readRouterPassword,
  type SecretStore,
} from "./credentialStore.js";
import { resolveLocalPath } from "./safePath.js";

// ─── Device configuration ────────────────────────────────────────────────────

export interface DeviceConfig {
  id: string;
  host: string;
  port: number;
  username: string;
  /** "password" or "key" — determines auth method */
  authMethod: "password" | "key";
  /** Path to private key file (when authMethod is "key") */
  privateKeyPath?: string;
  /** Optional pinned SSH host key SHA-256 fingerprint ("SHA256:<base64>" or 64-char hex) */
  hostKeyFingerprint?: string;
  /** Description for display — never sent to the router */
  description?: string;
}

// ─── Prompt & pager constants ────────────────────────────────────────────────

const PROMPT_SUFFIXES = ["#", ">", "$"] as const;

/** Regex that matches a CLI prompt at the end of buffered output */
const PROMPT_RE = /(?:[\w.-]+(?:\([^)]*\))?[#>$])\s*$/;

/** Pager strings the router emits mid-output — we auto-dismiss with a space */
const PAGER_PROMPTS = [
  "(press RETURN)",
  "--More--",
  "--- more ---",
  "Press any key",
] as const;

/** Reject ASCII control characters (including CR, LF, NUL, ESC) before writing to the shell */
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

// ─── Types ───────────────────────────────────────────────────────────────────

export interface ShellSession {
  conn: Client;
  channel: ClientChannel;
}

export interface CommandResult {
  output: string;
  raw: string;
}

export interface HostKeyVerificationResult {
  verified: boolean;
  method?: "fingerprint" | "known_hosts" | "insecure_opt_in";
  fingerprint: string;
  reason?: string;
}

export interface VerifyHostKeyOptions {
  /** Override known_hosts file paths (defaults to ROUTER_KNOWN_HOSTS + ~/.ssh/known_hosts) */
  knownHostsPaths?: string[];
  /** Override ISLAND_SSH_INSECURE_HOST_KEY env var */
  insecureOptIn?: boolean;
}

// ─── Host key verification ───────────────────────────────────────────────────

/**
 * Compute OpenSSH SHA-256 fingerprint ("SHA256:<base64>") and hex digest from a
 * raw SSH wire-format host public key buffer.
 */
export function computeHostKeyFingerprint(key: Buffer): {
  sha256Base64: string;
  sha256Hex: string;
  formatted: string;
} {
  const digest = crypto.createHash("sha256").update(key).digest();
  const sha256Base64 = digest.toString("base64").replace(/=+$/, "");
  const sha256Hex = digest.toString("hex");
  return {
    sha256Base64,
    sha256Hex,
    formatted: `SHA256:${sha256Base64}`,
  };
}

function timingSafeBufferEqual(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parsePinnedFingerprint(pinned: string): Buffer | null {
  const trimmed = pinned.trim();
  if (trimmed.length === 0) return null;

  if (/^sha256:/i.test(trimmed)) {
    const raw = trimmed.slice("sha256:".length).trim();
    const hexOnly = raw.replace(/:/g, "");
    if (/^[0-9a-f]{64}$/i.test(hexOnly)) {
      return Buffer.from(hexOnly, "hex");
    }
    if (/^[A-Za-z0-9+/]+=*$/.test(raw)) {
      const decoded = Buffer.from(raw, "base64");
      if (
        decoded.length === 32 &&
        decoded.toString("base64").replace(/=+$/, "") === raw.replace(/=+$/, "")
      ) {
        return decoded;
      }
    }
    return null;
  }

  const hexOnly = trimmed.replace(/:/g, "");
  if (/^[0-9a-f]{64}$/i.test(hexOnly)) {
    return Buffer.from(hexOnly, "hex");
  }

  return null;
}

function isInsecureHostKeyAllowed(override?: boolean): boolean {
  if (override !== undefined) return override;
  const raw = process.env["ISLAND_SSH_INSECURE_HOST_KEY"]?.trim().toLowerCase();
  return raw === "true" || raw === "1";
}

function expandTildePath(filePath: string): string {
  if (filePath === "~") return os.homedir();
  if (filePath.startsWith("~/")) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

function resolveKnownHostsPaths(overridePaths?: string[]): string[] {
  if (overridePaths !== undefined) {
    return overridePaths;
  }

  const candidates: string[] = [];
  const envPath = process.env["ROUTER_KNOWN_HOSTS"]?.trim();
  if (envPath && !envPath.includes("\0")) {
    candidates.push(path.resolve(expandTildePath(envPath)));
  }

  const defaultPath = path.join(os.homedir(), ".ssh", "known_hosts");
  if (!candidates.includes(defaultPath)) {
    candidates.push(defaultPath);
  }

  return candidates;
}

function globMatch(pattern: string, value: string): boolean {
  let p = 0;
  let v = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (v < value.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === value[v])) {
      p += 1;
      v += 1;
    } else if (p < pattern.length && pattern[p] === "*") {
      starIdx = p;
      matchIdx = v;
      p += 1;
    } else if (starIdx !== -1) {
      p = starIdx + 1;
      matchIdx += 1;
      v = matchIdx;
    } else {
      return false;
    }
  }

  while (p < pattern.length && pattern[p] === "*") {
    p += 1;
  }

  return p === pattern.length;
}

function matchHashedKnownHost(pattern: string, candidates: string[]): boolean {
  const parts = pattern.split("|");
  if (parts.length !== 4 || parts[0] !== "" || parts[1] !== "1") {
    return false;
  }

  const saltB64 = parts[2] ?? "";
  const hashB64 = parts[3] ?? "";
  if (
    !/^[A-Za-z0-9+/]+=*$/.test(saltB64) ||
    !/^[A-Za-z0-9+/]+=*$/.test(hashB64)
  ) {
    return false;
  }

  const salt = Buffer.from(saltB64, "base64");
  const expectedHash = Buffer.from(hashB64, "base64");
  if (salt.length === 0 || expectedHash.length !== 20) {
    return false;
  }

  for (const candidate of candidates) {
    const actualHash = crypto.createHmac("sha1", salt).update(candidate).digest();
    if (timingSafeBufferEqual(actualHash, expectedHash)) {
      return true;
    }
  }
  return false;
}

function matchKnownHostPattern(pattern: string, host: string, port: number): boolean {
  const normalizedHost = host.toLowerCase();
  const bracketed = `[${normalizedHost}]:${port}`;

  if (pattern.startsWith("|1|")) {
    const candidates = port === 22 ? [normalizedHost, bracketed] : [bracketed];
    return matchHashedKnownHost(pattern, candidates);
  }

  const normalizedPattern = pattern.toLowerCase();
  if (port === 22) {
    return globMatch(normalizedPattern, normalizedHost) || globMatch(normalizedPattern, bracketed);
  }
  return globMatch(normalizedPattern, bracketed);
}

function matchKnownHostList(hostField: string, host: string, port: number): boolean {
  const patterns = hostField.split(",");
  let matched = false;

  for (const rawPattern of patterns) {
    if (!rawPattern) continue;
    if (rawPattern.startsWith("!")) {
      if (matchKnownHostPattern(rawPattern.slice(1), host, port)) {
        return false;
      }
      continue;
    }
    if (matchKnownHostPattern(rawPattern, host, port)) {
      matched = true;
    }
  }

  return matched;
}

type KnownHostsOutcome =
  | { status: "matched" }
  | { status: "revoked" }
  | { status: "mismatch" }
  | { status: "not_found" };

function checkKnownHosts(
  host: string,
  port: number,
  keyBuf: Buffer,
  knownHostsPaths: string[],
): KnownHostsOutcome {
  let sawHostMatch = false;
  let foundValidKey = false;

  for (const filePath of knownHostsPaths) {
    let content: string;
    try {
      content = fs.readFileSync(filePath, "utf8");
    } catch {
      continue;
    }

    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;

      const fields = line.split(/\s+/);
      let marker: string | undefined;
      let hostField: string | undefined;
      let keyType: string | undefined;
      let keyB64: string | undefined;

      if (fields[0]?.startsWith("@")) {
        marker = fields[0].toLowerCase();
        hostField = fields[1];
        keyType = fields[2];
        keyB64 = fields[3];
      } else {
        hostField = fields[0];
        keyType = fields[1];
        keyB64 = fields[2];
      }

      if (!hostField || !keyType || !keyB64) continue;
      if (marker === "@cert-authority") continue;
      if (marker && marker !== "@revoked") continue;

      if (!matchKnownHostList(hostField, host, port)) continue;
      if (!/^[A-Za-z0-9+/]+=*$/.test(keyB64)) continue;

      const entryKey = Buffer.from(keyB64, "base64");
      if (entryKey.length === 0) continue;

      if (marker === "@revoked") {
        if (timingSafeBufferEqual(entryKey, keyBuf)) {
          return { status: "revoked" };
        }
        continue;
      }

      sawHostMatch = true;
      if (timingSafeBufferEqual(entryKey, keyBuf)) {
        foundValidKey = true;
      }
    }
  }

  if (foundValidKey) return { status: "matched" };
  if (sawHostMatch) return { status: "mismatch" };
  return { status: "not_found" };
}

/**
 * Verify a server's SSH host public key against:
 *  1. Pinned `device.hostKeyFingerprint` (if configured in devices.json)
 *  2. OpenSSH `known_hosts` files (`ROUTER_KNOWN_HOSTS` and `~/.ssh/known_hosts`)
 *  3. Explicit lab-only opt-out via `ISLAND_SSH_INSECURE_HOST_KEY=true`
 */
export function verifyHostKey(
  device: Pick<DeviceConfig, "host" | "port" | "hostKeyFingerprint">,
  key: Buffer | Uint8Array,
  options?: VerifyHostKeyOptions,
): HostKeyVerificationResult {
  const keyBuf = Buffer.isBuffer(key) ? key : Buffer.from(key);
  const port = device.port || 22;
  const host = device.host;
  const { formatted: fingerprint } = computeHostKeyFingerprint(keyBuf);
  const actualDigest = crypto.createHash("sha256").update(keyBuf).digest();
  const insecureOptIn = isInsecureHostKeyAllowed(options?.insecureOptIn);

  const pinned = device.hostKeyFingerprint?.trim();
  if (pinned) {
    const expectedDigest = parsePinnedFingerprint(pinned);
    if (expectedDigest && timingSafeBufferEqual(expectedDigest, actualDigest)) {
      return { verified: true, method: "fingerprint", fingerprint };
    }
    if (insecureOptIn) {
      return { verified: true, method: "insecure_opt_in", fingerprint };
    }
    if (!expectedDigest) {
      return {
        verified: false,
        fingerprint,
        reason:
          `Invalid hostKeyFingerprint format for ${host}:${port}: "${pinned}". ` +
          `Expected "SHA256:<base64>" or a 64-character SHA-256 hex digest. ` +
          `Received server fingerprint: ${fingerprint}.`,
      };
    }
    return {
      verified: false,
      fingerprint,
      reason:
        `SSH host key fingerprint mismatch for ${host}:${port}. ` +
        `Expected ${pinned}, received ${fingerprint}. ` +
        `Verify the router's host key before updating hostKeyFingerprint in devices.json ` +
        `(or set ISLAND_SSH_INSECURE_HOST_KEY=true for isolated lab use only).`,
    };
  }

  const knownHostsPaths = resolveKnownHostsPaths(options?.knownHostsPaths);
  const outcome = checkKnownHosts(host, port, keyBuf, knownHostsPaths);

  if (outcome.status === "matched") {
    return { verified: true, method: "known_hosts", fingerprint };
  }

  if (outcome.status === "revoked") {
    return {
      verified: false,
      fingerprint,
      reason:
        `SSH host key for ${host}:${port} (${fingerprint}) is marked @revoked in known_hosts. ` +
        `Connection refused.`,
    };
  }

  if (insecureOptIn) {
    return { verified: true, method: "insecure_opt_in", fingerprint };
  }

  const hostSpec = port === 22 ? host : `[${host}]:${port}`;
  const keyscanCmd = `ssh-keyscan -p ${port} ${host} >> ~/.ssh/known_hosts`;

  if (outcome.status === "mismatch") {
    return {
      verified: false,
      fingerprint,
      reason:
        `SSH host key mismatch for ${host}:${port} (possible MITM attack or changed router key). ` +
        `Received fingerprint: ${fingerprint}. ` +
        `If the router was legitimately reprovisioned, update known_hosts with: ` +
        `ssh-keygen -R ${hostSpec} && ${keyscanCmd} ` +
        `— or set ROUTER_KNOWN_HOSTS, pin hostKeyFingerprint: "${fingerprint}" in devices.json, ` +
        `or set ISLAND_SSH_INSECURE_HOST_KEY=true for isolated lab use only.`,
    };
  }

  return {
    verified: false,
    fingerprint,
    reason:
      `SSH host key verification failed for ${host}:${port}: host key not found in known_hosts. ` +
      `Received fingerprint: ${fingerprint}. ` +
      `Trust this router by running: ${keyscanCmd} ` +
      `— or set ROUTER_KNOWN_HOSTS, pin hostKeyFingerprint: "${fingerprint}" in devices.json, ` +
      `or set ISLAND_SSH_INSECURE_HOST_KEY=true for isolated lab use only.`,
  };
}

/**
 * Create an `ssh2` `hostVerifier` callback for `ConnectConfig` (with `hostHash` omitted
 * so `ssh2` supplies the raw host public key `Buffer`).
 */
export function createHostVerifier(
  device: Pick<DeviceConfig, "host" | "port" | "hostKeyFingerprint">,
  options?: VerifyHostKeyOptions & {
    onResult?: (result: HostKeyVerificationResult) => void;
  },
): (key: Buffer) => boolean {
  return (key: Buffer): boolean => {
    const result = verifyHostKey(device, key, options);
    options?.onResult?.(result);
    return result.verified;
  };
}

function readPrivateKey(keyPath: string): Buffer {
  const safePath = resolveLocalPath(keyPath, "privateKeyPath");
  // safePath is confined to the cwd or home directory.
  // nosec
  return fs.readFileSync(safePath);
}

// ─── Connection ──────────────────────────────────────────────────────────────

/**
 * Pick the SSH password for a device, in order: explicit argument,
 * ROUTER_PASS env var (from the shell or a `.env`), then the OS keychain.
 */
export async function resolveRouterPassword(
  device: DeviceConfig,
  password?: string,
  store: SecretStore | undefined = getDefaultSecretStore(),
): Promise<string> {
  if (password) {
    return password;
  }
  const envPass = process.env["ROUTER_PASS"];
  if (envPass) {
    return envPass;
  }
  const saved = await readRouterPassword(store, device.id);
  if (saved.password) {
    return saved.password;
  }
  const keychainNote = saved.error
    ? ` The OS keychain could not be read (${saved.error}); unlock it and try again.`
    : "";
  throw new Error(
    `No saved password for device '${device.id}'.${keychainNote} Run \`npx island-router-mcp\` to save it, or set ROUTER_PASS.`,
  );
}

/**
 * Open an interactive shell session to the Island Router.
 *
 * Automatically:
 *  - Verifies the SSH host key against hostKeyFingerprint or known_hosts
 *  - Connects via password or SSH key
 *  - Opens a wide interactive shell (220×50)
 *  - Waits for the initial banner/prompt
 *  - Sends `terminal length 0` to disable paging
 */
export async function openSession(
  device: DeviceConfig,
  password?: string,
  timeoutMs = 15_000,
): Promise<ShellSession> {
  const conn = new Client();
  let hostKeyFailureReason: string | undefined;

  const connectConfig: ConnectConfig = {
    host: device.host,
    port: device.port,
    username: device.username,
    readyTimeout: timeoutMs,
    hostVerifier: createHostVerifier(device, {
      onResult: (result) => {
        if (!result.verified && result.reason) {
          hostKeyFailureReason = result.reason;
        }
      },
    }),
  };

  if (device.authMethod === "key") {
    const envKey = process.env["ROUTER_KEY"];
    if (envKey) {
      connectConfig.privateKey = envKey;
    } else if (device.privateKeyPath) {
      connectConfig.privateKey = readPrivateKey(device.privateKeyPath);
    } else {
      throw new Error(
        `authMethod is 'key' for device '${device.id}', but neither ROUTER_KEY env var nor privateKeyPath is set`,
      );
    }
  } else {
    connectConfig.password = await resolveRouterPassword(device, password);
  }

  return new Promise<ShellSession>((resolve, reject) => {
    const timer = setTimeout(() => {
      conn.end();
      reject(new Error(`SSH connection to ${device.host} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    conn.on("error", (err) => {
      clearTimeout(timer);
      if (hostKeyFailureReason) {
        reject(new Error(hostKeyFailureReason, { cause: err }));
        return;
      }
      reject(err);
    });

    conn.on("ready", () => {
      // Request an interactive shell with a wide terminal
      conn.shell({ rows: 50, cols: 220, term: "vt100" }, async (err, channel) => {
        if (err) {
          clearTimeout(timer);
          conn.end();
          return reject(err);
        }

        const session: ShellSession = { conn, channel };

        try {
          // Wait for the initial banner/MOTD and first prompt
          await drain(channel, 2000);

          // Disable pager so all output streams without --More-- prompts
          await runCommand(session, "terminal length 0", 1000);

          clearTimeout(timer);
          resolve(session);
        } catch (initErr) {
          clearTimeout(timer);
          conn.end();
          reject(initErr);
        }
      });
    });

    conn.connect(connectConfig);
  });
}

/**
 * Close the SSH session cleanly.
 */
export function closeSession(session: ShellSession): void {
  try {
    session.channel.end();
  } catch {
    // ignore
  }
  try {
    session.conn.end();
  } catch {
    // ignore
  }
}

// ─── I/O helpers ─────────────────────────────────────────────────────────────

/**
 * Read all pending data from the shell channel until silence.
 * Returns the accumulated buffer as a string.
 */
function drain(channel: ClientChannel, waitMs = 500): Promise<string> {
  return new Promise((resolve) => {
    let buf = "";
    let timer: ReturnType<typeof setTimeout>;

    const resetTimer = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        channel.removeListener("data", onData);
        resolve(buf);
      }, waitMs);
    };

    const onData = (data: Buffer) => {
      buf += data.toString("utf8");
      resetTimer();
    };

    channel.on("data", onData);
    resetTimer();
  });
}

/**
 * Check if output ends with a CLI prompt (Router#, Router(config)#, etc.)
 */
function endsWithPrompt(text: string): boolean {
  const trimmed = text.trimEnd();
  return PROMPT_RE.test(trimmed) ||
    PROMPT_SUFFIXES.some((s) => trimmed.endsWith(s));
}

/**
 * Check if output contains any pager prompt that needs dismissing.
 */
function containsPager(text: string): boolean {
  const lower = text.toLowerCase();
  return PAGER_PROMPTS.some((p) => lower.includes(p.toLowerCase()));
}

// ─── Command execution ──────────────────────────────────────────────────────

async function collectCommandOutput(
  channel: ClientChannel,
  waitMs: number,
  maxPages: number,
  page = 0,
  output = "",
): Promise<string> {
  if (page >= maxPages) return output;

  const chunk = await drain(channel, waitMs);
  const allOutput = output + chunk;

  if (containsPager(chunk)) {
    channel.write(" ");
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    return collectCommandOutput(channel, waitMs, maxPages, page + 1, allOutput);
  }

  if (endsWithPrompt(allOutput) || chunk.length === 0) {
    return allOutput;
  }

  return collectCommandOutput(channel, waitMs, maxPages, page + 1, allOutput);
}

/**
 * Send a single command to the Island Router CLI and return its output.
 *
 * Automatically dismisses pager prompts (--More--, press RETURN, etc.)
 * so multi-page output is fully captured.
 *
 * @param session  Active shell session
 * @param cmd      CLI command string (no trailing newline)
 * @param waitMs   Milliseconds to wait for output after each read
 * @param maxPages Maximum pager pages to auto-advance (safety limit)
 */
export async function runCommand(
  session: ShellSession,
  cmd: string,
  waitMs = 1500,
  maxPages = 30,
): Promise<string> {
  if (CONTROL_CHAR_RE.test(cmd)) {
    throw new Error("Invalid CLI command: contains control characters or newlines");
  }

  const { channel } = session;

  // Send the command
  channel.write(cmd + "\n");

  const allOutput = await collectCommandOutput(channel, waitMs, maxPages);

  return stripCommandEcho(allOutput, cmd);
}

/**
 * Run multiple commands sequentially and return results keyed by command.
 */
export async function runCommands(
  session: ShellSession,
  commands: Array<{ cmd: string; waitMs?: number }>,
): Promise<Record<string, string>> {
  return runCommandsSequentially(session, commands);
}

async function runCommandsSequentially(
  session: ShellSession,
  commands: Array<{ cmd: string; waitMs?: number }>,
  index = 0,
  results: Record<string, string> = {},
): Promise<Record<string, string>> {
  const command = commands[index];
  if (!command) return results;

  results[command.cmd] = await runCommand(session, command.cmd, command.waitMs);
  return runCommandsSequentially(session, commands, index + 1, results);
}

// ─── Output cleaning ─────────────────────────────────────────────────────────

/**
 * Strip the echoed command line and trailing prompt from raw output.
 */
function stripCommandEcho(raw: string, cmd: string): string {
  const lines = raw.split("\n");
  const filtered: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();

    // Skip echoed command
    if (trimmed === cmd.trim()) continue;

    // Skip prompt-only lines
    if (PROMPT_RE.test(trimmed) && trimmed.length < 40) continue;

    // Skip pager artifacts
    if (PAGER_PROMPTS.some((p) => trimmed.toLowerCase().includes(p.toLowerCase()))) continue;

    filtered.push(line);
  }

  return filtered.join("\n").trim();
}

// ─── Convenience: one-shot command ───────────────────────────────────────────

/**
 * Connect, run a single command, disconnect. Good for quick one-off queries.
 */
export async function execOneShot(
  device: DeviceConfig,
  cmd: string,
  password?: string,
): Promise<string> {
  const session = await openSession(device, password);
  try {
    return await runCommand(session, cmd);
  } finally {
    closeSession(session);
  }
}
