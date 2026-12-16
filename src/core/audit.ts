/**
 * Structured audit log for write (configure) attempts.
 *
 * One JSON line per attempt — success, failure, or denial — written to stderr as
 * `[island-audit] {...}`, or appended to the file named by `ISLAND_AUDIT_LOG`
 * (confined to the working or home directory). Never written to stdout: stdout
 * carries the MCP protocol and AXI's TOON output.
 *
 * Params are redacted before logging: secret-looking keys, URL credentials and
 * secret query parameters never reach the log.
 *
 * Each record says who asked: the OS user and machine running the program, its
 * pid, the MCP client that called (as the client names itself), an optional
 * `ISLAND_AUDIT_ACTOR` label (e.g. a cron job), and the router login used.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import os from "node:os";
import { resolveLocalPath } from "../safePath.js";

export type AuditSurface = "mcp" | "axi" | "agent" | "installer" | "core";
/** `unconfirmed`: the commands ran without an error, but the result does not show the change as done. */
export type AuditStatus = "ok" | "unconfirmed" | "error" | "denied";

/** Who made the attempt. `client` and `label` are self-reported, not authenticated. */
export interface AuditActor {
  os_user: string | null;
  machine: string;
  pid: number;
  /** MCP client name/version as the client reported it, e.g. `claude-code/2.1.0`. */
  client: string | null;
  /** `ISLAND_AUDIT_ACTOR`, e.g. `nightly-cron`. */
  label: string | null;
}

export interface AuditRecord {
  timestamp: string;
  surface: AuditSurface;
  actor: AuditActor;
  device_id: string | null;
  /** Router login the write used (e.g. `admin`). */
  router_user: string | null;
  action: string;
  params: Record<string, unknown>;
  status: AuditStatus;
  duration_ms: number;
  error?: string;
  /** What to check on the router: always set when `unconfirmed`, and when an `ok` change could not be read back. */
  warning?: string;
}

export interface AuditAttempt {
  surface: AuditSurface;
  deviceId?: string | null;
  action: string;
  params?: unknown;
  /** Calling client, e.g. the MCP client's reported name/version. */
  client?: string | null;
  /** Router login used for the write. */
  routerUser?: string | null;
}

/** Where audit lines go. Tests may replace it with `configureAuditSink`. */
export type AuditSink = (line: string) => void;

const AUDIT_PREFIX = "[island-audit]";
const REDACTED = "[REDACTED]";
const MAX_STRING_LENGTH = 256;
const MAX_ERROR_LENGTH = 1_000;
const MAX_DEPTH = 4;

// Names are compared after lower-casing and dropping everything but letters and
// digits, so `api_key`, `API-Key` and `apiKey` all read as `apikey`.
const SECRET_NAME_FRAGMENTS = [
  "pass", // password, passwd, passphrase
  "secret", // client_secret
  "token", // access_token
  "apikey",
  "privatekey",
  "credential",
  "cookie",
  "sessionid",
  "signature",
  "authorization",
];
const SECRET_EXACT_NAMES = new Set(["key", "sig", "auth"]);
// `auth` as a word part (authKey, x-auth, oauth) but not `author`/`authority`.
const AUTH_PART_RE = /auth(?!o)/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;
// One query/fragment parameter: separator, raw name, raw value.
const QUERY_PARAM_RE = /([?&;#])([^=&;#\s]+)=([^&;#\s]*)/g;

/** True when a parameter or field name looks like it holds a secret. */
export function isSecretName(name: string): boolean {
  const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (SECRET_EXACT_NAMES.has(normalized) || AUTH_PART_RE.test(normalized)) return true;
  return SECRET_NAME_FRAGMENTS.some((fragment) => normalized.includes(fragment));
}

function decodeName(raw: string): string {
  try {
    return decodeURIComponent(raw.replaceAll("+", " "));
  } catch {
    return raw;
  }
}

/** Redact URL credentials and secret query parameters (names may be %-encoded). */
function redactUrlSecrets(text: string): string {
  return text
    .replace(URL_USERINFO_RE, `$1${REDACTED}@`)
    .replace(QUERY_PARAM_RE, (match, sep: string, name: string) =>
      isSecretName(decodeName(name)) ? `${sep}${name}=${REDACTED}` : match,
    );
}

// ─── Redaction ───────────────────────────────────────────────────────────────

/** Redact credentials embedded in a string value and bound its length. */
export function redactString(value: string): string {
  let out = redactUrlSecrets(value).replace(CONTROL_CHARS_RE, " ");
  if (out.length > MAX_STRING_LENGTH) {
    out = `${out.slice(0, MAX_STRING_LENGTH)}…`;
  }
  return out;
}

function redactValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === "string") return redactString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= MAX_DEPTH) return "[TRUNCATED]";
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redactValue(v, depth + 1));
  if (typeof value === "object") {
    return redactObject(value as Record<string, unknown>, depth + 1);
  }
  if (typeof value === "bigint") return value.toString();
  return `[${typeof value}]`;
}

function redactObject(obj: Record<string, unknown>, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined) continue;
    out[key] = isSecretName(key) ? REDACTED : redactValue(val, depth);
  }
  return out;
}

/** Sanitize action params for the audit log. The `action` key is logged separately. */
export function redactParams(params: unknown): Record<string, unknown> {
  if (!params || typeof params !== "object" || Array.isArray(params)) return {};
  const { action: _action, ...rest } = params as Record<string, unknown>;
  return redactObject(rest, 0);
}

// ─── Sink ────────────────────────────────────────────────────────────────────

let sinkOverride: AuditSink | undefined;
let lastWarning: string | undefined;

/** Replace the audit sink (tests). Pass undefined to restore the default. */
export function configureAuditSink(sink: AuditSink | undefined): void {
  sinkOverride = sink;
}

function warnOnce(message: string): void {
  if (message === lastWarning) return;
  lastWarning = message;
  process.stderr.write(`${AUDIT_PREFIX} warning: ${message}\n`);
}

/** Resolve `ISLAND_AUDIT_LOG` to a confined path, or null for stderr. Throws on a rejected path. */
export function resolveAuditLogPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env["ISLAND_AUDIT_LOG"]?.trim();
  if (!raw) return null;
  return resolveLocalPath(raw, "ISLAND_AUDIT_LOG path");
}

/** Human-readable audit destination for startup banners. */
export function describeAuditDestination(env: NodeJS.ProcessEnv = process.env): string {
  try {
    return resolveAuditLogPath(env) ?? "stderr";
  } catch (err) {
    return `stderr (ISLAND_AUDIT_LOG rejected: ${err instanceof Error ? err.message : String(err)})`;
  }
}

function defaultSink(line: string): void {
  let filePath: string | null = null;
  try {
    filePath = resolveAuditLogPath();
  } catch (err) {
    warnOnce(
      `ISLAND_AUDIT_LOG rejected (${err instanceof Error ? err.message : String(err)}); writing audit records to stderr`,
    );
  }

  if (filePath) {
    try {
      appendPrivate(filePath, `${line}\n`);
      return;
    } catch (err) {
      const reason =
        err instanceof AuditFileError ? err.message : ((err as NodeJS.ErrnoException).code ?? "write failed");
      warnOnce(`cannot append to ISLAND_AUDIT_LOG (${reason}); writing audit records to stderr`);
    }
  }
  process.stderr.write(`${AUDIT_PREFIX} ${line}\n`);
}

class AuditFileError extends Error {}

/**
 * Append to the audit file, keeping it owner-only. `mode` only applies when the
 * file is created, so an existing file that others can read is tightened to 0600
 * first; if that fails (e.g. another user owns it) nothing is written.
 */
function appendPrivate(filePath: string, text: string): void {
  const fd = fs.openSync(filePath, "a", 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new AuditFileError("not a regular file");
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
      try {
        fs.fchmodSync(fd, 0o600);
      } catch {
        throw new AuditFileError("readable by other users and cannot be restricted to 0600");
      }
      warnOnce("ISLAND_AUDIT_LOG was readable by other users; permissions tightened to 0600");
    }
    fs.writeSync(fd, text);
  } finally {
    fs.closeSync(fd);
  }
}

/** Emit one audit record as a single JSON line. Never throws. */
export function writeAuditRecord(record: AuditRecord): void {
  try {
    const line = JSON.stringify(record);
    (sinkOverride ?? defaultSink)(line);
  } catch {
    // Auditing must never break the write path it observes.
  }
}

// ─── Attempt tracking ────────────────────────────────────────────────────────

const deniedErrors = new WeakSet<object>();
const activeAttempt = new AsyncLocalStorage<AuditAttempt>();

const MAX_LABEL_LENGTH = 64;

function osUser(): string | null {
  try {
    return os.userInfo().username || null;
  } catch {
    // No passwd entry (some containers): fall back to the environment.
    return process.env["USER"] ?? process.env["USERNAME"] ?? null;
  }
}

function shortLabel(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return redactString(trimmed).slice(0, MAX_LABEL_LENGTH);
}

/** Who is running this attempt (OS user, machine, pid, client, label). */
export function describeActor(client?: string | null): AuditActor {
  return {
    os_user: osUser(),
    machine: os.hostname(),
    pid: process.pid,
    client: shortLabel(client),
    label: shortLabel(process.env["ISLAND_AUDIT_ACTOR"]),
  };
}

/**
 * Fill in details of the write being audited right now (inner layers learn the
 * device and router login after the adapter opened the attempt). Never overwrites.
 */
export function annotateAuditAttempt(fields: Pick<AuditAttempt, "deviceId" | "routerUser" | "client">): void {
  const active = activeAttempt.getStore();
  if (!active) return;
  if (active.deviceId == null && fields.deviceId != null) active.deviceId = fields.deviceId;
  if (active.routerUser == null && fields.routerUser != null) active.routerUser = fields.routerUser;
  if (active.client == null && fields.client != null) active.client = fields.client;
}

/** The configure action being audited right now (e.g. `update`), or undefined outside a write. */
export function currentAuditAction(): string | undefined {
  return activeAttempt.getStore()?.action;
}

/** Mark an error as a policy denial (read-only mode, missing confirmation). */
export function markDenied<E extends Error>(err: E): E {
  deniedErrors.add(err);
  return err;
}

function isDenied(err: unknown): boolean {
  return typeof err === "object" && err !== null && deniedErrors.has(err);
}

function errorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const redacted = redactUrlSecrets(message).replace(CONTROL_CHARS_RE, " ");
  return redacted.length > MAX_ERROR_LENGTH ? `${redacted.slice(0, MAX_ERROR_LENGTH)}…` : redacted;
}

/** The result field that says whether a write action is done; see `saveChange` in configure.ts. */
const DONE_FLAGS = ["applied", "configured", "removed", "deleted", "updated", "cleared"] as const;

/** Status of a write that did not throw: with a warning, it counts as `ok` only if a flag says done. */
function outcomeOf(result: unknown): { status: AuditStatus; warning?: string } {
  const fields = (typeof result === "object" && result !== null ? result : {}) as Record<string, unknown>;
  const { warning } = fields;
  if (typeof warning !== "string") return { status: "ok" };
  const done = DONE_FLAGS.some((flag) => fields[flag] === true);
  return { status: done ? "ok" : "unconfirmed", warning: errorMessage(warning) };
}

/**
 * Run one write attempt and audit its outcome (ok / unconfirmed / error / denied).
 * Nested calls (an adapter wrapping `dispatchConfigure`) are recorded once, by
 * the outermost attempt. `attempt` is read when the record is written, so the
 * caller may fill in `deviceId` / `params` once it has resolved them.
 */
export async function auditWriteAttempt<T>(
  attempt: AuditAttempt,
  fn: () => Promise<T>,
): Promise<T> {
  if (activeAttempt.getStore()) {
    return fn();
  }

  const started = Date.now();
  const record = (status: AuditStatus, details: Pick<AuditRecord, "error" | "warning"> = {}): void => {
    writeAuditRecord({
      timestamp: new Date().toISOString(),
      surface: attempt.surface,
      actor: describeActor(attempt.client),
      device_id: attempt.deviceId ?? null,
      router_user: attempt.routerUser ?? null,
      action: attempt.action,
      params: redactParams(attempt.params),
      status,
      duration_ms: Date.now() - started,
      ...details,
    });
  };

  try {
    const result = await activeAttempt.run(attempt, fn);
    const { status, ...details } = outcomeOf(result);
    record(status, details);
    return result;
  } catch (err) {
    record(isDenied(err) ? "denied" : "error", { error: errorMessage(err) });
    throw err;
  }
}
