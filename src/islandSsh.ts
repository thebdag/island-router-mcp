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
  /**
   * Optional read-only router login (Island Router's `user` account). When set,
   * every read connects with it, so the router itself refuses changes on those
   * connections; only configure actions use the admin login above.
   */
  readOnlyLogin?: ReadOnlyLogin;
  /** Internal: which saved credential this config connects with (set by `readLoginDevice`). */
  loginRole?: "admin" | "read";
}

export interface ReadOnlyLogin {
  /** Read-only account name (`user` on Island Router). */
  username: string;
  authMethod: "password" | "key";
  /** Private key for this login (when authMethod is "key"); else `ROUTER_READ_KEY`. */
  privateKeyPath?: string;
}

// ─── Prompt & pager constants ────────────────────────────────────────────────

/**
 * A bare CLI prompt on its own line (matched against ANSI-stripped text):
 * `Router#`, `Router>`, `island-1(vlan10)#`.
 */
const PROMPT_LINE_RE = /^[\w.-]+(?:\([^)\r\n]*\))?[#>$]$/;

/** Prompts longer than this are treated as output, not a prompt. */
const MAX_PROMPT_LENGTH = 64;

/** How much of the buffer tail to scan for a trailing prompt. */
const PROMPT_SCAN_TAIL = 1024;

/** Pager strings the router emits mid-output — we auto-dismiss with a space */
const PAGER_PROMPTS = [
  "(press RETURN)",
  "--More--",
  "--- more ---",
  "Press any key",
] as const;

/**
 * ANSI / VT100 escape sequences: CSI (`ESC [ … final`), OSC (`ESC ] … BEL|ST`),
 * charset selection (`ESC ( B`), and two-byte `ESC <char>` sequences (`ESC =`, `ESC M`).
 */
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[()*+][0-9A-Za-z]|[0-~])/g;

/** Reject ASCII control characters (including CR, LF, NUL, ESC) before writing to the shell */
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

// ─── Types ───────────────────────────────────────────────────────────────────

export interface ShellSession {
  conn: Client;
  channel: ClientChannel;
  /** Set once the channel or connection has closed or errored. */
  closed?: boolean;
  /** Set when a read failed mid-command (timeout, pager overflow); state unknown, never reuse. */
  broken?: boolean;
  /** `read` when connected with the device's read-only login. */
  loginRole?: "admin" | "read";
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
 * Pick the SSH password for a device, in order: explicit argument, the env var
 * (ROUTER_PASS, or ROUTER_READ_PASS for the read-only login), then the OS keychain.
 * The read-only login never falls back to the admin password.
 */
export async function resolveRouterPassword(
  device: DeviceConfig,
  password?: string,
  store: SecretStore | undefined = getDefaultSecretStore(),
): Promise<string> {
  if (password) {
    return password;
  }
  const role = device.loginRole ?? "admin";
  const envName = role === "read" ? "ROUTER_READ_PASS" : "ROUTER_PASS";
  const envPass = process.env[envName];
  if (envPass) {
    return envPass;
  }
  const saved = await readRouterPassword(store, device.id, role);
  if (saved.password) {
    return saved.password;
  }
  const keychainNote = saved.error
    ? ` The OS keychain could not be read (${saved.error}); unlock it and try again.`
    : "";
  const which = role === "read" ? `the read-only login ('${device.username}') of device` : "device";
  throw new Error(
    `No saved password for ${which} '${device.id}'.${keychainNote} Run \`npx island-router-mcp\` to save it, or set ${envName}.`,
  );
}

/**
 * Open an interactive shell session to the Island Router.
 *
 * Automatically:
 *  - Verifies the SSH host key against hostKeyFingerprint or known_hosts
 *  - Connects via password or SSH key
 *  - Opens a wide interactive shell (220×50)
 *  - Waits for the initial banner and first prompt
 *  - Sends `terminal length 0` to disable paging
 *  - Tracks channel/connection close and error events on the session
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
    // Detect half-open TCP connections (matters for pooled sessions).
    keepaliveInterval: 10_000,
    keepaliveCountMax: 3,
    hostVerifier: createHostVerifier(device, {
      onResult: (result) => {
        if (!result.verified && result.reason) {
          hostKeyFailureReason = result.reason;
        }
      },
    }),
  };

  if (device.authMethod === "key") {
    const keyEnv = device.loginRole === "read" ? "ROUTER_READ_KEY" : "ROUTER_KEY";
    const envKey = process.env[keyEnv];
    if (envKey) {
      connectConfig.privateKey = envKey;
    } else if (device.privateKeyPath) {
      connectConfig.privateKey = readPrivateKey(device.privateKeyPath);
    } else {
      throw new Error(
        `authMethod is 'key' for device '${device.id}', but neither ${keyEnv} env var nor privateKeyPath is set`,
      );
    }
  } else {
    connectConfig.password = await resolveRouterPassword(device, password);
  }

  const startedAt = Date.now();

  return new Promise<ShellSession>((resolve, reject) => {
    let settled = false;
    let session: ShellSession | undefined;

    const fail = (err: Error): void => {
      if (session) session.closed = true;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        conn.end();
      } catch {
        // ignore
      }
      reject(err);
    };

    const timer = setTimeout(() => {
      fail(new Error(`SSH connection to ${device.host} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    conn.on("error", (err) => {
      if (hostKeyFailureReason) {
        fail(new Error(hostKeyFailureReason, { cause: err }));
        return;
      }
      fail(err);
    });
    conn.on("close", () => {
      if (session) session.closed = true;
    });

    conn.on("ready", () => {
      // Request an interactive shell with a wide terminal
      conn.shell({ rows: 50, cols: 220, term: "vt100" }, (err, channel) => {
        if (err) {
          fail(err);
          return;
        }

        const active: ShellSession = {
          conn,
          channel,
          closed: false,
          broken: false,
          loginRole: device.loginRole ?? "admin",
        };
        session = active;
        // Permanent listeners: record the lifecycle, and make sure an `error` event
        // can never crash the process (EventEmitter throws on unhandled `error`).
        channel.on("close", () => {
          active.closed = true;
        });
        channel.on("error", () => {
          active.closed = true;
        });

        const remaining = (): number => Math.max(1_000, timeoutMs - (Date.now() - startedAt));

        void (async () => {
          try {
            // Wait for the banner/MOTD and first prompt (returns as soon as the prompt shows).
            await readUntilPrompt(active, {
              label: "login banner",
              idleMs: 2_000,
              timeoutMs: remaining(),
            });

            // Disable pager so all output streams without --More-- prompts
            await runCommand(active, "terminal length 0", 1_000, 30, { timeoutMs: remaining() });

            if (settled) {
              closeSession(active);
              return;
            }
            settled = true;
            clearTimeout(timer);
            resolve(active);
          } catch (initErr) {
            fail(initErr instanceof Error ? initErr : new Error(String(initErr)));
          }
        })();
      });
    });

    conn.connect(connectConfig);
  });
}

/**
 * Close the SSH session cleanly.
 */
export function closeSession(session: ShellSession): void {
  session.closed = true;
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

/** True when the session's channel and connection have not closed or errored. */
export function isSessionOpen(session: ShellSession): boolean {
  return session.closed !== true;
}

// ─── Output cleaning ─────────────────────────────────────────────────────────

/** Remove ANSI / VT100 escape sequences (colors, cursor moves, charset switches). */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

/**
 * Normalize raw terminal output into plain text:
 *  - strips ANSI/VT100 escape sequences
 *  - applies backspaces (`a\bb` → `b`)
 *  - normalizes CRLF to LF, and treats a lone CR as "overwrite this line"
 */
export function cleanTerminalOutput(raw: string): string {
  let text = stripAnsi(raw);

  // Apply backspaces: each one erases the preceding character on the same line.
  if (text.includes("\b")) text = applyBackspaces(text);

  // CRLF → LF, and a bare CR returns to the line start (later text overwrites).
  if (text.includes("\r")) {
    text = text
      .split("\n")
      .map((line) => {
        let end = line.length;
        while (end > 0 && line[end - 1] === "\r") end -= 1;
        const visible = line.slice(0, end);
        return visible.slice(visible.lastIndexOf("\r") + 1);
      })
      .join("\n");
  }
  return text;
}

function applyBackspaces(text: string): string {
  const out: string[] = [];
  for (const ch of text) {
    if (ch !== "\b") {
      out.push(ch);
    } else if (out.length > 0 && out[out.length - 1] !== "\n") {
      out.pop();
    }
  }
  return out.join("");
}

/** True when `line` (already cleaned) is a bare CLI prompt such as `Router#` or `Router(vlan10)#`. */
export function isPromptLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_PROMPT_LENGTH && PROMPT_LINE_RE.test(trimmed);
}

/**
 * Return the prompt when `raw` output ends with one (no trailing newline), else null.
 * Only the tail is inspected so long outputs stay cheap to scan.
 */
export function matchTrailingPrompt(raw: string): string | null {
  const tail = cleanTerminalOutput(raw.slice(-PROMPT_SCAN_TAIL));
  const lastLine = tail.slice(tail.lastIndexOf("\n") + 1);
  return isPromptLine(lastLine) ? lastLine.trim() : null;
}

/** True when the prompt shows a sub-context, e.g. `Router(vlan10)#` (interface context). */
export function isSubContextPrompt(prompt: string): boolean {
  const p = prompt.trim();
  const close = p.length - 2;
  if (close < 1 || !"#>$".includes(p[close + 1]!) || p[close] !== ")") return false;
  const open = p.lastIndexOf("(", close);
  return open !== -1 && !p.slice(open + 1, close).includes(")");
}

function containsPager(text: string): boolean {
  const lower = text.toLowerCase();
  return PAGER_PROMPTS.some((p) => lower.includes(p.toLowerCase()));
}

/** Remove pager prompt tokens from a line. Returns null when nothing but a pager prompt remains. */
function removePagerTokens(line: string): string | null {
  let result = line;
  let removed = false;
  for (const pager of PAGER_PROMPTS) {
    const lower = pager.toLowerCase();
    let idx = result.toLowerCase().indexOf(lower);
    while (idx !== -1) {
      removed = true;
      result = result.slice(0, idx) + result.slice(idx + pager.length);
      idx = result.toLowerCase().indexOf(lower);
    }
  }
  if (removed && result.trim().length === 0) return null;
  return result;
}

function isEchoLine(trimmed: string, cmd: string): boolean {
  if (trimmed === cmd) return true;
  if (!trimmed.endsWith(cmd)) return false;
  // `Router#show version` — prompt and echo on the same line
  return isPromptLine(trimmed.slice(0, trimmed.length - cmd.length));
}

/**
 * Strip ANSI escapes, the echoed command line, bare prompt lines, and pager
 * artifacts from raw shell output.
 */
export function stripCommandEcho(raw: string, cmd: string): string {
  const command = stripAnsi(cmd).trim();
  const filtered: string[] = [];
  let echoRemoved = false;

  for (const rawLine of cleanTerminalOutput(raw).split("\n")) {
    const line = removePagerTokens(rawLine);
    if (line === null) continue;
    const trimmed = line.trim();

    if (!echoRemoved && command.length > 0 && isEchoLine(trimmed, command)) {
      echoRemoved = true;
      continue;
    }
    if (isPromptLine(trimmed)) continue;

    filtered.push(line);
  }

  return filtered.join("\n").trim();
}

// ─── Prompt-driven reader ────────────────────────────────────────────────────

export interface ReadOptions {
  /** Used in error messages (usually the command). */
  label?: string;
  /**
   * Silence fallback: resolve after this many ms without data even when no prompt
   * was recognized (keeps unusual prompts working). 0 disables the fallback.
   */
  idleMs?: number;
  /** Hard deadline in ms. The read rejects when it passes. */
  timeoutMs?: number;
  /** Maximum pager prompts to dismiss before giving up. */
  maxPages?: number;
  /** Quiet window after a prompt match before resolving (guards against chunk splits). */
  settleMs?: number;
  /** Text to write to the channel once listeners are attached (e.g. `show version\n`). */
  send?: string;
}

export interface ReadResult {
  output: string;
  /** The prompt the output ended with, or null when the read ended on silence. */
  prompt: string | null;
}

/** The SSH channel or connection closed/errored while a command was running. */
export class SshSessionClosedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SshSessionClosedError";
  }
}

/** The router did not return to a prompt before the hard timeout. */
export class SshCommandTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SshCommandTimeoutError";
  }
}

const DEFAULT_SETTLE_MS = 100;
const MIN_HARD_TIMEOUT_MS = 60_000;

function defaultHardTimeout(idleMs: number): number {
  return Math.max(MIN_HARD_TIMEOUT_MS, idleMs * 10);
}

type Listener = (...args: unknown[]) => void;

interface EventSource {
  on(event: string, listener: Listener): unknown;
  removeListener(event: string, listener: Listener): unknown;
}

function asEventSource(value: unknown): EventSource | null {
  if (
    value &&
    typeof (value as EventSource).on === "function" &&
    typeof (value as EventSource).removeListener === "function"
  ) {
    return value as EventSource;
  }
  return null;
}

/**
 * Read shell output until it ends with a CLI prompt.
 *
 * Resolves as soon as a prompt is seen (after a short settle window), dismisses
 * pager prompts, falls back to `idleMs` of silence for unrecognized prompts, and
 * rejects immediately if the channel closes or errors mid-read.
 */
export async function readUntilPrompt(
  session: ShellSession,
  options: ReadOptions = {},
): Promise<ReadResult> {
  const label = options.label ?? "command";
  const idleMs = options.idleMs ?? 1_500;
  const timeoutMs = options.timeoutMs ?? defaultHardTimeout(idleMs);
  const maxPages = options.maxPages ?? 30;
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;

  if (!isSessionOpen(session)) {
    throw new SshSessionClosedError(`SSH session is closed; cannot read output of '${label}'`);
  }

  const { channel } = session;
  const sources: Array<{ source: EventSource; event: string; listener: Listener }> = [];
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;

  const listen = (target: unknown, event: string, listener: Listener): void => {
    const source = asEventSource(target);
    if (!source) return;
    source.on(event, listener);
    sources.push({ source, event, listener });
  };

  try {
    return await new Promise<ReadResult>((resolve, reject) => {
      let buf = "";
      let scanFrom = 0;
      let pages = 0;
      let done = false;

      const finish = (result: ReadResult): void => {
        if (done) return;
        done = true;
        resolve(result);
      };
      const fail = (err: Error): void => {
        if (done) return;
        done = true;
        reject(err);
      };

      const armIdle = (): void => {
        if (idleMs <= 0) return;
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          finish({ output: buf, prompt: matchTrailingPrompt(buf) });
        }, idleMs);
      };

      const onData = (data: unknown): void => {
        buf += Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
        clearTimeout(settleTimer);
        armIdle();

        const fresh = buf.slice(scanFrom);
        if (containsPager(stripAnsi(fresh))) {
          scanFrom = buf.length;
          pages += 1;
          if (pages > maxPages) {
            session.broken = true;
            fail(new Error(`Output of '${label}' exceeded ${maxPages} pager pages`));
            return;
          }
          channel.write(" ");
          return;
        }

        const prompt = matchTrailingPrompt(buf);
        if (prompt !== null) {
          settleTimer = setTimeout(() => finish({ output: buf, prompt }), settleMs);
        }
      };

      const onClose = (): void => {
        session.closed = true;
        fail(
          new SshSessionClosedError(
            `SSH session closed while waiting for output of '${label}'`,
          ),
        );
      };

      const onError = (err: unknown): void => {
        session.closed = true;
        const message = err instanceof Error ? err.message : String(err);
        fail(
          new SshSessionClosedError(
            `SSH session error while waiting for output of '${label}': ${message}`,
            { cause: err },
          ),
        );
      };

      listen(channel, "data", onData);
      listen(channel, "close", onClose);
      listen(channel, "end", onClose);
      listen(channel, "error", onError);
      listen(session.conn, "close", onClose);
      listen(session.conn, "error", onError);

      hardTimer = setTimeout(() => {
        session.broken = true;
        fail(
          new SshCommandTimeoutError(
            `Timed out after ${timeoutMs}ms waiting for the router prompt after '${label}'`,
          ),
        );
      }, timeoutMs);

      armIdle();

      if (options.send !== undefined) {
        try {
          channel.write(options.send);
        } catch (err) {
          onError(err);
        }
      }
    });
  } finally {
    clearTimeout(idleTimer);
    clearTimeout(settleTimer);
    clearTimeout(hardTimer);
    for (const { source, event, listener } of sources) {
      source.removeListener(event, listener);
    }
  }
}

// ─── Command execution ──────────────────────────────────────────────────────

export interface CommandOptions {
  /** Hard deadline in ms (default: max(60s, waitMs × 10)). */
  timeoutMs?: number;
  /** Quiet window after a prompt match before resolving. */
  settleMs?: number;
  /**
   * Only a prompt ends the read: silence never counts as "done". Use for
   * long-running writes (firmware update) that can pause mid-output; the read
   * then rejects at the hard timeout if the prompt never returns.
   */
  requirePrompt?: boolean;
}

/**
 * Send a single command to the Island Router CLI and return its cleaned output.
 *
 * Returns as soon as the router prints its prompt. Dismisses pager prompts
 * (--More--, press RETURN, etc.), rejects immediately if the SSH session drops,
 * and rejects after a hard timeout.
 *
 * @param session  Active shell session
 * @param cmd      CLI command string (no trailing newline)
 * @param waitMs   Silence fallback in ms, used only when no prompt is recognized
 *                 (ignored with `options.requirePrompt`)
 * @param maxPages Maximum pager pages to auto-advance (safety limit)
 * @param options  Hard timeout and settle window overrides
 */
export async function runCommand(
  session: ShellSession,
  cmd: string,
  waitMs = 1500,
  maxPages = 30,
  options: CommandOptions = {},
): Promise<string> {
  if (CONTROL_CHAR_RE.test(cmd)) {
    throw new Error("Invalid CLI command: contains control characters or newlines");
  }
  if (!isSessionOpen(session)) {
    throw new SshSessionClosedError(`SSH session is closed; cannot run '${cmd}'`);
  }

  const { output } = await readUntilPrompt(session, {
    label: cmd,
    idleMs: options.requirePrompt ? 0 : waitMs,
    maxPages,
    timeoutMs: options.timeoutMs ?? defaultHardTimeout(waitMs),
    settleMs: options.settleMs,
    send: `${cmd}\n`,
  });

  return stripCommandEcho(output, cmd);
}

/**
 * Send an empty line and wait for the prompt. Used to check that a reused
 * session is alive and back at a prompt. Returns the prompt.
 */
export async function probeSession(session: ShellSession, timeoutMs = 5_000): Promise<string> {
  if (!isSessionOpen(session)) {
    throw new SshSessionClosedError("SSH session is closed");
  }
  const { prompt } = await readUntilPrompt(session, {
    label: "(prompt probe)",
    idleMs: 0,
    timeoutMs,
    settleMs: 50,
    send: "\n",
  });
  if (!prompt) {
    throw new Error("SSH session did not return a prompt");
  }
  return prompt;
}

/**
 * Run multiple commands sequentially and return results keyed by command.
 */
export async function runCommands(
  session: ShellSession,
  commands: Array<{ cmd: string; waitMs?: number }>,
): Promise<Record<string, string>> {
  const results: Record<string, string> = {};
  for (const command of commands) {
    results[command.cmd] = await runCommand(session, command.cmd, command.waitMs);
  }
  return results;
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
