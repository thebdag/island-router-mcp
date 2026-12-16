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
import { findCliError } from "./core/cliErrors.js";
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
 * What a CLI prompt usually looks like (matched against ANSI-stripped text):
 * `Router#`, `Router>`, `island-1(vlan10)#`. The hostname is optional: a live
 * Island Router (fw 4.x, admin login) prompts with a bare `>`. Output can look like
 * this too, so it only finds the prompt at login; after that `session.prompt` decides.
 */
const PROMPT_LINE_RE = /^[\w.-]*(?:\([^)\r\n]*\))?[#>$]$/;

/**
 * Every shape an unfamiliar prompt may have (`vlan10 >`, `[island] #`). Only such a line is
 * tested with an empty line; any other unfinished line could be a question, where an empty
 * line may mean "yes", so nothing is sent and the read times out.
 */
const PROMPT_SHAPE_RE = /^[\w.@:/~-]*(?:\([\w.:/ -]+\)|\[[\w.:/ -]+\])? ?[#>$]$/;

/** A line that may be asking something. `Try "?"` is part of the router's error replies. */
const QUESTION_RE = /\?(?!")|[[(]\s*y\b|[[(]\s*yes\b|\by(?:es)?\s*\/\s*no?\b|\bconfirm\b|\bpassword\b|(?::\s*$)/i;

/** Prompts longer than this are treated as output, not a prompt. */
const MAX_PROMPT_LENGTH = 64;

/** How much of the buffer tail to scan for a trailing prompt. */
const PROMPT_SCAN_TAIL = 1024;

/** Pager strings the router emits mid-output — we auto-dismiss with a space */
const PAGER_PROMPTS = ["--More--", "--- more ---", "(press RETURN)", "Press any key"] as const;

/** The same for a write, where "Press any key" may be a real question ("... to cancel"). */
const WRITE_PAGER_PROMPTS = PAGER_PROMPTS.slice(0, 2);

/**
 * ANSI / VT100 escape sequences: CSI (`ESC [ … final`), OSC (`ESC ] … BEL|ST`),
 * charset selection (`ESC ( B`), and two-byte `ESC <char>` sequences (`ESC =`, `ESC M`).
 */
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[()*+][0-9A-Za-z]|[0-~])/g;

/** Reject ASCII control characters (including CR, LF, NUL, ESC) before writing to the shell */
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * Disables the pager at login. It is harmless to repeat and prints nothing, so it is
 * also sent after a write, to catch what the write prints after its prompt.
 */
const PAGER_OFF_COMMAND = "terminal length 0";

/** Ctrl-C: stops the router's foreground command. */
const CTRL_C = "\x03";

/**
 * Commands that only read, so Ctrl-C can never leave a change half done.
 * Anything else (firmware `update` above all) is never interrupted.
 */
const INTERRUPTIBLE_RE = /^(?:show|ping)(?: |$)/i;

/**
 * Commands whose echo comes back exactly as typed: plain ASCII, short enough not to
 * wrap on the 220-column terminal, and no `?` (the CLI's help key).
 */
const PLAIN_ECHO_RE = /^[ ->@-~]{1,150}$/;

/**
 * Most output one command may return. A normal running-config is about 106 lines
 * (a few KB), so 4 MiB leaves ~1000x headroom, while a runaway `show history`
 * (about 12 MB/s) is stopped in well under a second.
 */
export const MAX_OUTPUT_CHARS = 4 * 1024 * 1024;

/** How much of its end a write's output keeps when it is trimmed at the cap. */
const TRIMMED_TAIL_CHARS = 64 * 1024;

// ─── Types ───────────────────────────────────────────────────────────────────

export interface ShellSession {
  conn: Client;
  channel: ClientChannel;
  /** Set once the channel or connection has closed or errored. */
  closed?: boolean;
  /** Set when a read failed mid-command (timeout, output or pager overflow); state unknown, never reuse. */
  broken?: boolean;
  /**
   * The router's global prompt exactly as drawn (`> `, `Router# `), learned at login.
   * Once set, only a prompt ends a read, never silence.
   */
  prompt?: string;
  /** The interface name, from `interface <name>` until `end` brings the global prompt back. */
  context?: string;
  /** The interface prompt, when the router has shown one that differs from `prompt`. */
  contextPrompt?: string;
  /** Whether the router echoes commands, learned at login. If so, a reply starts at its echo. */
  echoes?: boolean;
  /** What `terminal length 0` printed at login (normally nothing), so a repeat can be compared. */
  pagerOffReply?: string;
  /** The last command sent, to name the source of output that arrives late. */
  lastCommand?: string;
  /** Set once anything but a read was sent: abandoned reads then never send Ctrl-C. */
  wrote?: boolean;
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
 *  - Waits for the initial banner and learns the router's prompt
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

        // A little less than `timer`, whose error cannot say what the router was showing.
        const remaining = (): number => Math.max(1_000, timeoutMs - 250 - (Date.now() - startedAt));

        void (async () => {
          try {
            await logIn(active, remaining);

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
 * Learn the prompt and whether the router echoes, and disable the pager. The echo of
 * `terminal length 0` marks where its reply starts, so prompts drawn twice, late banner
 * text and stray prompt-like lines cannot shift later replies by one command.
 */
async function logIn(session: ShellSession, remaining: () => number): Promise<void> {
  const banner = await readUntilPrompt(session, {
    label: "login banner",
    learnPrompt: "",
    idleMs: 2_000,
    timeoutMs: remaining(),
  });
  session.prompt = banner.prompt ?? undefined;
  const reply = await readUntilPrompt(session, {
    label: PAGER_OFF_COMMAND,
    learnPrompt: "",
    idleMs: 2_000,
    timeoutMs: remaining(),
    send: `${PAGER_OFF_COMMAND}\n`,
    echo: PAGER_OFF_COMMAND,
    echoOptional: true,
  });
  session.prompt = reply.prompt ?? undefined;
  session.echoes = reply.echoed;
  session.pagerOffReply = stripCommandEcho(reply.output, PAGER_OFF_COMMAND, reply.prompt);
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
  return trimmed.length <= MAX_PROMPT_LENGTH && PROMPT_LINE_RE.test(trimmed) && !QUESTION_RE.test(trimmed);
}

/**
 * True when an unfamiliar `line` can only be a prompt: it has a prompt's shape, does not ask
 * anything, and shows either a `(context)` or `name`, the interface or hostname just entered.
 */
function couldBePrompt(line: string, name: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed.length <= MAX_PROMPT_LENGTH &&
    PROMPT_SHAPE_RE.test(trimmed) &&
    !QUESTION_RE.test(trimmed) &&
    (/[)\]] ?.$/.test(trimmed) || trimmed.toLowerCase().includes(name.toLowerCase()))
  );
}

/** The last line of `output` that has text and is not one of `skip`, shortened for an error message. */
function lastLine(output: string, ...skip: ReadonlyArray<string | undefined>): string {
  const lines = cleanTerminalOutput(output.slice(-PROMPT_SCAN_TAIL)).split("\n");
  return (lines.map((line) => line.trim()).filter((line) => line && !skip.includes(line)).at(-1) ?? "").slice(0, 200);
}

/** The unfinished line `raw` ends with ("" after a newline). Only the tail is inspected. */
function trailingLine(raw: string): string {
  const tail = cleanTerminalOutput(raw.slice(-PROMPT_SCAN_TAIL));
  return tail.slice(tail.lastIndexOf("\n") + 1);
}

/**
 * Return the prompt when `raw` output ends with one (no trailing newline), else null.
 * Only the tail is inspected so long outputs stay cheap to scan.
 */
export function matchTrailingPrompt(raw: string): string | null {
  const lastLine = trailingLine(raw);
  return isPromptLine(lastLine) ? lastLine.trim() : null;
}

/** True when `line` is `prompt` drawn once or more, whatever the spacing. */
function isOnlyPrompt(line: string, prompt: string): boolean {
  return line.trim() !== "" && line.replaceAll(prompt.trim(), "").trim() === "";
}

/**
 * The session's prompt at the end of `raw`, or null. `exact` is false when it is not
 * drawn as it was at login: then it may be output (a lone `>` against the prompt `> `).
 * Before login has learned the prompt, anything that looks like one counts.
 */
function matchSessionPrompt(
  session: ShellSession,
  raw: string,
): { line: string; exact: boolean } | null {
  const line = trailingLine(raw);
  const { prompt, contextPrompt } = session;
  if (prompt === undefined) return isPromptLine(line) ? { line, exact: true } : null;
  if (line === prompt || line === contextPrompt || isContextFormOf(line, prompt)) {
    return { line, exact: true };
  }
  return isOnlyPrompt(line, prompt) ? { line: prompt, exact: false } : null;
}

/** `Router(vlan10)# ` is the interface-context form of `Router# `. */
function isContextFormOf(line: string, prompt: string): boolean {
  const symbolAt = prompt.trimEnd().length - 1;
  const symbol = prompt.slice(symbolAt);
  return (
    line.startsWith(`${prompt.slice(0, symbolAt)}(`) && line.endsWith(`)${symbol}`) && isSubContextPrompt(line)
  );
}

/** True when the prompt shows a sub-context, e.g. `Router(vlan10)#` (interface context). */
export function isSubContextPrompt(prompt: string): boolean {
  const p = prompt.trim();
  const close = p.length - 2;
  if (close < 1 || !"#>$".includes(p[close + 1]!) || p[close] !== ")") return false;
  const open = p.lastIndexOf("(", close);
  return open !== -1 && !p.slice(open + 1, close).includes(")");
}

function containsPager(text: string, pagers: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return pagers.some((p) => lower.includes(p.toLowerCase()));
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

function isEchoLine(trimmed: string, cmd: string, prompt?: string): boolean {
  if (trimmed === cmd) return true;
  if (!trimmed.endsWith(cmd)) return false;
  // `Router#show version` — prompt and echo on the same line
  const start = trimmed.slice(0, trimmed.length - cmd.length).trim();
  return isPromptLine(start) || start === prompt?.trim();
}

function hasEcho(raw: string, cmd: string): boolean {
  return cleanTerminalOutput(raw)
    .split("\n")
    .some((line) => isEchoLine(line.trim(), cmd.trim()));
}

/**
 * Move what precedes a second echo of `cmd`, one at a prompt, out of its reply. The first echo
 * was then made by the terminal while the earlier command still ran.
 */
function splitAtSecondEcho(session: ShellSession, reply: ReadResult, cmd: string): ReadResult {
  const lines = reply.echoed ? cleanTerminalOutput(reply.output).split("\n") : [];
  const at = lines.map((l) => l.trim() !== cmd && isEchoLine(l.trim(), cmd, session.prompt)).lastIndexOf(true);
  if (at <= 0) return reply;
  const before = [reply.before, ...lines.slice(1, at)].join("\n");
  return { ...reply, before, output: lines.slice(at).join("\n") };
}

/**
 * Strip ANSI escapes, the echoed command line and the prompt the output ends with.
 * Text before the echo belongs to an earlier command, so it is dropped too. Lines inside
 * the output that only look like a prompt (a lone `#`) are data and stay.
 */
export function stripCommandEcho(raw: string, cmd: string, prompt?: string | null): string {
  const command = stripAnsi(cmd).trim();
  let lines = cleanTerminalOutput(raw).split("\n");

  const echoAt = command.length > 0 ? lines.findIndex((l) => isEchoLine(l.trim(), command)) : -1;
  lines = lines.slice(echoAt + 1);

  while (lines.length > 0 && lines.at(-1)!.trim() === "") lines.pop();
  const last = lines.at(-1)?.trim();
  if (last !== undefined && (prompt ? isOnlyPrompt(last, prompt) : isPromptLine(last))) lines.pop();

  return lines.join("\n").trim();
}

/**
 * What `raw` says apart from blank lines, prompts, `^C` and the `terminal length 0` echo:
 * "" when an idle router printed nothing of its own.
 */
function realOutput(session: ShellSession, raw: string): string {
  const prompts = [session.prompt?.trim(), session.contextPrompt?.trim()];
  return cleanTerminalOutput(raw)
    .split("\n")
    .map((line) => line.replaceAll("^C", "").trim())
    .filter(
      (line) =>
        !prompts.includes(line) &&
        !isEchoLine(line, PAGER_OFF_COMMAND, session.prompt) &&
        !line.split(/\s+/).every((word) => word === "" || isPromptLine(word)),
    )
    .join("\n");
}

/** Shorten a write's output to its error lines and its end, so the command can run on. */
function trimWriteOutput(output: string): string {
  const keepFrom = output.length - TRIMMED_TAIL_CHARS;
  const lineEnd = Math.max(output.lastIndexOf("\n", keepFrom), output.lastIndexOf("\r", keepFrom));
  const cutAt = lineEnd > 0 ? lineEnd : keepFrom;
  const errors = output
    .slice(0, cutAt)
    .split(/[\r\n]+/)
    .map((line) => stripAnsi(line).slice(0, 500))
    .filter((line) => findCliError(line) !== null);
  return [...errors.slice(0, 100), "[earlier output trimmed]", output.slice(cutAt)].join("\n");
}

/** What to do about a read that is too long. */
function narrowHint(cmd: string): string {
  if (/^show history\b/i.test(cmd)) {
    return "read a shorter time range: set 'time' (such as 1h or 10m) on history or subscribers, or use 'begin 10m' in a show history command";
  }
  if (/^show log\b/i.test(cmd)) {
    return "read part of the log with a show command instead, such as 'show log last priority 4' or 'show log module dhcpd'";
  }
  return "use a narrower show command";
}

// ─── Prompt-driven reader ────────────────────────────────────────────────────

export interface ReadOptions {
  /** Used in error messages (usually the command). */
  label?: string;
  /**
   * Silence fallback: resolve after this many ms without data on a session whose prompt
   * is not known (one not opened by `openSession`). 0 disables the fallback.
   */
  idleMs?: number;
  /** Hard deadline in ms. The read rejects when it passes. */
  timeoutMs?: number;
  /** Maximum pager prompts to dismiss before giving up. */
  maxPages?: number;
  /** Quiet window after a prompt match before resolving (guards against prompt-like output). */
  settleMs?: number;
  /** Text to write to the channel once listeners are attached (e.g. `show version\n`). */
  send?: string;
  /**
   * The command whose echo must appear before a prompt ends the read, on a session known
   * to echo. What came before the echo is returned apart, as `before`.
   */
  echo?: string;
  /** At login: without an echo, accept the prompt after `NO_ECHO_WAIT_MS` and report `echoed: false`. */
  echoOptional?: boolean;
  /**
   * The prompt may be one not seen before, showing this name ("" at login: any name). A line
   * that could only be such a prompt (`couldBePrompt`) and stays quiet for `idleMs`
   * (`settleMs` for the usual shape) is tested with an empty line: a prompt is drawn again.
   */
  learnPrompt?: string;
  /**
   * The command changes something: over the output cap, drop old output (except error lines)
   * instead of failing, and send nothing at "Press any key".
   */
  isWrite?: boolean;
  /** Send Ctrl-C when the read is abandoned (timeout, output cap, page limit). Reads only. */
  interruptOnAbandon?: boolean;
  /** Send Ctrl-C after this many ms, then read to the prompt as usual. Reads only. */
  interruptAfterMs?: number;
}

export interface ReadResult {
  output: string;
  /** What arrived before the command's echo: late output of earlier commands. */
  before: string;
  /** True when the command's echo was seen. */
  echoed: boolean;
  /** The prompt the output ended with, exactly as drawn, or null when the read ended on silence. */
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

/** The command printed more than `MAX_OUTPUT_CHARS`, so it was abandoned. */
export class SshOutputLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SshOutputLimitError";
  }
}

/** The router printed more for an earlier command after that command's prompt had returned. */
export class SshLateOutputError extends Error {
  readonly earlierCommand: string;
  readonly lateOutput: string;

  constructor(earlierCommand: string, command: string, lateOutput: string) {
    super(
      `More output for '${earlierCommand}' arrived after its prompt, when '${command}' had already been sent, ` +
        `so the earlier reply was incomplete: ${lateOutput.slice(0, 300)}`,
    );
    this.name = "SshLateOutputError";
    this.earlierCommand = earlierCommand;
    this.lateOutput = lateOutput;
  }
}

/**
 * How long the router must stay quiet at a prompt before a command counts as done. A lone
 * symbol such as `>` can also be the start of an output line, so it gets longer. A write
 * gets longer still, because an error can follow the prompt, and a firmware update longest.
 */
const DEFAULT_SETTLE_MS = 100;
const BARE_PROMPT_SETTLE_MS = 250;
const WRITE_SETTLE_MS = 500;
const UPDATE_SETTLE_MS = 3_000;
/** The same, for a line that matches the prompt except for its spacing. */
const INEXACT_PROMPT_SETTLE_MS = 2_000;
/** How long login waits for an echo before deciding that the router does not echo. */
const NO_ECHO_WAIT_MS = 3_000;
const MIN_HARD_TIMEOUT_MS = 60_000;
/** How long an abandoned read waits for the prompt after Ctrl-C. */
const ABANDON_WAIT_MS = 2_000;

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
 * Read shell output until it ends with the session's prompt.
 *
 * Resolves once the router is quiet at its prompt, dismisses pager prompts, and rejects
 * immediately if the channel closes or errors mid-read. `idleMs` of silence ends a read
 * only on a session whose prompt is not known. A read abandoned at the hard timeout,
 * output cap or page limit rejects and marks the session broken; a broken session
 * accepts no further reads.
 */
export async function readUntilPrompt(
  session: ShellSession,
  options: ReadOptions = {},
): Promise<ReadResult> {
  const label = options.label ?? "command";
  const idleMs = options.idleMs ?? 1_500;
  const timeoutMs = options.timeoutMs ?? defaultHardTimeout(idleMs);
  const maxPages = options.maxPages ?? 30;
  const settleMs =
    options.settleMs ?? (session.prompt?.trim().length === 1 ? BARE_PROMPT_SETTLE_MS : DEFAULT_SETTLE_MS);

  if (!isSessionOpen(session)) {
    throw new SshSessionClosedError(`SSH session is closed; cannot read output of '${label}'`);
  }
  if (session.broken) {
    throw new Error(`SSH session is out of step after a failed command; cannot run '${label}'`);
  }

  const { channel } = session;
  const sources: Array<{ source: EventSource; event: string; listener: Listener }> = [];
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  let interruptTimer: ReturnType<typeof setTimeout> | undefined;

  const listen = (target: unknown, event: string, listener: Listener): void => {
    const source = asEventSource(target);
    if (!source) return;
    source.on(event, listener);
    sources.push({ source, event, listener });
  };

  try {
    return await new Promise<ReadResult>((resolve, reject) => {
      let buf = "";
      /** Newest text, enough to spot a pager, echo or prompt split across chunks without rescanning `buf`. */
      let recent = "";
      let before = "";
      let echoed = false;
      let pages = 0;
      let done = false;
      /** True while a prompt is showing and only its quiet window is left. */
      let settling = false;
      /** The line under test as a new prompt, and where in `buf` the answer to the empty line starts. */
      let candidate: { line: string; from: number } | undefined;
      /** Why the read was given up; set while waiting for Ctrl-C to take effect. */
      let abandoned: Error | undefined;

      /** What the router said last, for the error about a write or login that did not finish. */
      const lastWords = (): string => {
        if (!options.isWrite && options.learnPrompt === undefined) return "";
        const line = lastLine(buf, session.prompt?.trim(), options.echo);
        return line && `; its last line was '${line}'`;
      };
      const finish = (prompt: string | null): void => {
        if (done) return;
        done = true;
        resolve({ output: buf, before, echoed, prompt });
      };
      const fail = (err: Error): void => {
        if (done) return;
        done = true;
        reject(abandoned ?? err);
      };
      /** Give up on the read; a read-only command is stopped with Ctrl-C first. */
      const abandon = (err: Error): void => {
        if (done || abandoned) return;
        session.broken = true;
        if (!options.interruptOnAbandon || session.wrote) {
          fail(err);
          return;
        }
        abandoned = err;
        buf = "";
        recent = "";
        for (const timer of [quietTimer, hardTimer, interruptTimer]) clearTimeout(timer);
        hardTimer = setTimeout(() => fail(err), ABANDON_WAIT_MS);
        send(CTRL_C);
      };

      const send = (text: string): void => {
        try {
          channel.write(text);
        } catch (err) {
          onError(err);
        }
      };
      const interrupt = (): void => {
        interruptTimer = undefined;
        if (settling) {
          // A prompt is showing: look again once it has had time to settle.
          interruptTimer = setTimeout(interrupt, settleMs);
          return;
        }
        send(CTRL_C);
        armQuiet();
      };

      const dismissPager = (): void => {
        pages += 1;
        if (pages > maxPages) {
          abandon(new Error(`Output of '${label}' exceeded ${maxPages} pager pages`));
          return;
        }
        const lineStart = buf.lastIndexOf("\n") + 1;
        buf = buf.slice(0, lineStart) + (removePagerTokens(buf.slice(lineStart)) ?? "");
        recent = "";
        send(" ");
      };
      const testCandidate = (line: string): void => {
        candidate = { line, from: buf.length };
        send("\n");
      };

      /** Once the echo is in, move what came before it out of the reply. */
      const findEcho = (echo: string): void => {
        // A first line that starts before `recent` is incomplete, so it cannot be judged.
        let start = recent.length < buf.length ? recent.indexOf("\n") + 1 : 0;
        for (let end = recent.indexOf("\n", start); end !== -1; end = recent.indexOf("\n", start)) {
          const line = cleanTerminalOutput(recent.slice(start, end + 1)).trim();
          if (isEchoLine(line, echo, session.contextPrompt ?? session.prompt)) {
            before = buf.slice(0, buf.length - recent.length + start);
            buf = `${echo}\n${recent.slice(end + 1)}`;
            echoed = true;
            return;
          }
          start = end + 1;
        }
      };

      /** Decide from the newest line what it means if the router now stays quiet. */
      const armQuiet = (): void => {
        clearTimeout(quietTimer);
        settling = false;
        const settle = (prompt: string, ms: number): void => {
          settling = true;
          quietTimer = setTimeout(() => finish(prompt), ms);
        };

        const line = trailingLine(recent);
        // A real pager waits on the last line; the same words inside the output do not count.
        if (containsPager(line, options.isWrite ? WRITE_PAGER_PROMPTS : PAGER_PROMPTS)) {
          quietTimer = setTimeout(dismissPager, DEFAULT_SETTLE_MS);
          return;
        }

        if (candidate !== undefined) {
          const { line: wanted, from } = candidate;
          const answer = cleanTerminalOutput(buf.slice(from)).split("\n");
          const last = answer.pop()!;
          if (answer.every((l) => l.trim() === "") && (last.trim() === "" || last === wanted)) {
            if (last === wanted) {
              buf = buf.slice(0, from);
              candidate = undefined;
              settle(wanted, settleMs);
            }
            return;
          }
          candidate = undefined;
        }

        const match = matchSessionPrompt(session, recent);
        if (options.echo !== undefined && !echoed && (session.echoes || options.echoOptional)) {
          if (match && options.echoOptional) settle(match.line, NO_ECHO_WAIT_MS);
          return;
        }
        if (match) {
          settle(match.line, match.exact ? settleMs : Math.max(settleMs, INEXACT_PROMPT_SETTLE_MS));
        } else if (options.learnPrompt !== undefined) {
          const lineAbove = lastLine(buf.slice(0, Math.max(0, buf.lastIndexOf("\n"))));
          if (!couldBePrompt(line, options.learnPrompt) || QUESTION_RE.test(lineAbove)) return;
          quietTimer = setTimeout(() => testCandidate(line), isPromptLine(line) ? settleMs : idleMs);
        } else if (session.prompt === undefined && idleMs > 0 && interruptTimer === undefined) {
          quietTimer = setTimeout(() => finish(null), idleMs);
        }
      };

      const onData = (data: unknown): void => {
        const text = Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
        recent = (recent + text).slice(-(text.length + PROMPT_SCAN_TAIL));
        if (abandoned) {
          if (matchSessionPrompt(session, recent)) fail(abandoned);
          return;
        }
        buf += text;
        if (options.echo !== undefined && !echoed) findEcho(options.echo);
        if (buf.length > MAX_OUTPUT_CHARS) {
          if (!options.isWrite) {
            abandon(
              new SshOutputLimitError(
                `Output of '${label}' exceeded ${MAX_OUTPUT_CHARS / 1024 / 1024} MB; ${narrowHint(label)}`,
              ),
            );
            return;
          }
          buf = `${echoed ? options.echo : ""}\n${trimWriteOutput(buf)}`;
          candidate = undefined;
        }
        armQuiet();
      };

      const onClose = (): void => {
        session.closed = true;
        fail(
          new SshSessionClosedError(
            `SSH session closed while waiting for output of '${label}'${lastWords()}`,
          ),
        );
      };

      const onError = (err: unknown): void => {
        session.closed = true;
        const message = err instanceof Error ? err.message : String(err);
        fail(
          new SshSessionClosedError(
            `SSH session error while waiting for output of '${label}': ${message}${lastWords()}`,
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
        abandon(
          new SshCommandTimeoutError(
            `Timed out after ${timeoutMs}ms waiting for the router prompt after '${label}'${lastWords()}`,
          ),
        );
      }, timeoutMs);
      if (options.interruptAfterMs !== undefined) {
        interruptTimer = setTimeout(interrupt, options.interruptAfterMs);
      }

      armQuiet();

      if (options.send !== undefined) send(options.send);
    });
  } finally {
    clearTimeout(quietTimer);
    clearTimeout(hardTimer);
    clearTimeout(interruptTimer);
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
   * Only a prompt ends the read, even on a session whose prompt is not known, and only
   * after a long quiet window. Use for long-running writes (firmware update) that can
   * pause mid-output; the read then rejects at the hard timeout if the prompt never returns.
   */
  requirePrompt?: boolean;
  /**
   * Send Ctrl-C after this many ms, then read to the prompt as a normal success. For
   * commands that run until stopped, such as `ping`; only `show`/`ping` accept it.
   */
  interruptAfterMs?: number;
}

/**
 * Send a single command to the Island Router CLI and return its cleaned output.
 *
 * Returns as soon as the router prints its prompt. Dismisses pager prompts
 * (--More--, press RETURN, etc.), rejects immediately if the SSH session drops,
 * and rejects after a hard timeout or more than `MAX_OUTPUT_CHARS` of output. An
 * abandoned `show`/`ping` is stopped with Ctrl-C; any other command never is.
 *
 * Anything but `show`/`ping` is a write. At the global prompt a harmless command
 * (`terminal length 0`) follows it, and what the router prints until that one is answered,
 * such as a late error, is part of the returned output. In interface context the next command
 * does that job: late output makes it throw `SshLateOutputError`. A write whose reply ends
 * with what may be a question throws too, before anything else is sent.
 *
 * @param session  Active shell session
 * @param cmd      CLI command string (no trailing newline)
 * @param waitMs   Silence fallback in ms, used only on a session whose prompt is not known
 *                 (ignored with `options.requirePrompt`), and how long an unfamiliar prompt
 *                 must stay quiet before it is tested with an empty line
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

  const isRead = INTERRUPTIBLE_RE.test(cmd);
  if (options.interruptAfterMs !== undefined && !isRead) {
    throw new Error(`interruptAfterMs is only for show and ping commands, not '${cmd}'`);
  }
  const isWrite = !isRead && cmd !== PAGER_OFF_COMMAND;
  if (isWrite) session.wrote = true;
  session.context = /^interface (\S+)/i.exec(cmd)?.[1] ?? session.context;
  const leavesContext = cmd === "end";
  const newHostname = session.context === undefined ? /^hostname (\S+)/i.exec(cmd)?.[1] : undefined;

  const timeoutMs = options.timeoutMs ?? defaultHardTimeout(waitMs);
  const earlierCommand = session.lastCommand;
  session.lastCommand = cmd;

  const result = await readUntilPrompt(session, {
    label: cmd,
    idleMs: options.requirePrompt ? 0 : waitMs,
    maxPages,
    timeoutMs,
    settleMs: options.settleMs ?? (options.requirePrompt ? UPDATE_SETTLE_MS : isWrite ? WRITE_SETTLE_MS : undefined),
    send: `${cmd}\n`,
    echo: PLAIN_ECHO_RE.test(cmd) ? cmd.trim() : undefined,
    learnPrompt: session.prompt === undefined || leavesContext ? undefined : (newHostname ?? session.context),
    isWrite,
    interruptOnAbandon: isRead,
    interruptAfterMs: options.interruptAfterMs,
  });

  const reply = splitAtSecondEcho(session, result, cmd.trim());
  const late = earlierCommand === undefined ? "" : realOutput(session, reply.before);
  if (late) throw new SshLateOutputError(earlierCommand!, cmd, late);
  if (session.echoes === false && [cmd, PAGER_OFF_COMMAND].some((c) => hasEcho(reply.output, c))) {
    session.broken = true;
    throw new Error(`The router's replies are out of step with the commands sent; cannot trust the reply to '${cmd}'`);
  }

  const output = stripCommandEcho(reply.output, cmd, reply.prompt);
  if (session.prompt === undefined) {
    session.prompt = reply.prompt ?? undefined;
    return output;
  }
  if (!isWrite || reply.prompt === null) return output;

  const said = lastLine(output);
  if (QUESTION_RE.test(said) && findCliError(said) === null) {
    session.broken = true;
    throw new Error(`The router may be waiting for an answer after '${cmd}': '${said}'. Nothing more was sent`);
  }

  if (newHostname !== undefined) {
    session.prompt = reply.prompt;
  } else if (reply.prompt.trim() !== session.prompt.trim()) {
    if (session.context === undefined || leavesContext) {
      session.broken = true;
      throw new Error(
        `The router shows the prompt '${reply.prompt.trim()}' after '${cmd}', not its global prompt '${session.prompt.trim()}'`,
      );
    }
    session.contextPrompt = reply.prompt;
  }
  if (session.context !== undefined && !leavesContext) return output;

  session.context = undefined;
  session.contextPrompt = undefined;
  if (!session.echoes) return output;
  const rest = await readLateOutput(session, timeoutMs, said);
  return [output, rest].filter(Boolean).join("\n");
}

/**
 * Repeat `terminal length 0` after a write and wait for its echo and prompt. Returns
 * anything the write printed after its own prompt, such as a late error.
 *
 * This catches late output; it does not prove that the write is over. Where the terminal
 * itself echoes, text sent while a command still runs is echoed at once, so a write that
 * shows a false prompt and then stays quiet for both quiet windows is still taken as done.
 */
async function readLateOutput(session: ShellSession, timeoutMs: number, said: string): Promise<string> {
  const { before, output, prompt } = await readUntilPrompt(session, {
    label: `${PAGER_OFF_COMMAND} after ${session.lastCommand}${said && ` (its last line: ${said})`}`,
    idleMs: 0,
    timeoutMs,
    settleMs: WRITE_SETTLE_MS,
    send: `${PAGER_OFF_COMMAND}\n`,
    echo: PAGER_OFF_COMMAND,
    isWrite: true,
  });
  const own = stripCommandEcho(output, PAGER_OFF_COMMAND, prompt);
  return [before, own === session.pagerOffReply ? "" : own]
    .map((text) => realOutput(session, text))
    .filter(Boolean)
    .join("\n");
}

/**
 * Send an empty line and wait for the prompt. Used to check that a reused
 * session is alive and back at a prompt. Returns the prompt.
 */
export async function probeSession(session: ShellSession, timeoutMs = 5_000): Promise<string> {
  if (!isSessionOpen(session)) {
    throw new SshSessionClosedError("SSH session is closed");
  }
  const { output, prompt } = await readUntilPrompt(session, {
    label: "(prompt probe)",
    idleMs: 0,
    timeoutMs,
    settleMs: 50,
    send: "\n",
  });
  if (!prompt) {
    throw new Error("SSH session did not return a prompt");
  }
  if (realOutput(session, output)) {
    throw new Error("SSH session still had output from an earlier command");
  }
  return prompt.trim();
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
