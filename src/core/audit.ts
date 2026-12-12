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
 */

import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import { resolveLocalPath } from "../safePath.js";

export type AuditSurface = "mcp" | "axi" | "agent" | "core";
export type AuditStatus = "ok" | "error" | "denied";

export interface AuditRecord {
  timestamp: string;
  surface: AuditSurface;
  device_id: string | null;
  action: string;
  params: Record<string, unknown>;
  status: AuditStatus;
  duration_ms: number;
  error?: string;
}

export interface AuditAttempt {
  surface: AuditSurface;
  deviceId?: string | null;
  action: string;
  params?: unknown;
}

/** Where audit lines go. Tests may replace it with `configureAuditSink`. */
export type AuditSink = (line: string) => void;

const AUDIT_PREFIX = "[island-audit]";
const REDACTED = "[REDACTED]";
const MAX_STRING_LENGTH = 256;
const MAX_ERROR_LENGTH = 1_000;
const MAX_DEPTH = 4;

const SECRET_KEY_RE =
  /pass(?:word|phrase|wd)?|secret|token|api[-_]?key|private[-_]?key|credential|auth(?!o)|cookie|session[-_]?id/i;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;
const SECRET_QUERY_RE =
  /([?&](?:pass(?:word)?|secret|token|api[-_]?key|key|auth|sig|signature|access[-_]?token)=)[^&#\s]*/gi;

// ─── Redaction ───────────────────────────────────────────────────────────────

/** Redact credentials embedded in a string value and bound its length. */
export function redactString(value: string): string {
  let out = value
    .replace(URL_USERINFO_RE, `$1${REDACTED}@`)
    .replace(SECRET_QUERY_RE, `$1${REDACTED}`)
    .replace(CONTROL_CHARS_RE, " ");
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
  return String(value);
}

function redactObject(obj: Record<string, unknown>, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined) continue;
    out[key] = SECRET_KEY_RE.test(key) ? REDACTED : redactValue(val, depth);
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
      fs.appendFileSync(filePath, `${line}\n`, { encoding: "utf8", mode: 0o600 });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "write failed";
      warnOnce(`cannot append to ISLAND_AUDIT_LOG (${code}); writing audit records to stderr`);
    }
  }
  process.stderr.write(`${AUDIT_PREFIX} ${line}\n`);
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
  const redacted = message
    .replace(URL_USERINFO_RE, `$1${REDACTED}@`)
    .replace(SECRET_QUERY_RE, `$1${REDACTED}`)
    .replace(CONTROL_CHARS_RE, " ");
  return redacted.length > MAX_ERROR_LENGTH ? `${redacted.slice(0, MAX_ERROR_LENGTH)}…` : redacted;
}

/**
 * Run one write attempt and audit its outcome (ok / error / denied).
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
  const record = (status: AuditStatus, err?: unknown): void => {
    writeAuditRecord({
      timestamp: new Date().toISOString(),
      surface: attempt.surface,
      device_id: attempt.deviceId ?? null,
      action: attempt.action,
      params: redactParams(attempt.params),
      status,
      duration_ms: Date.now() - started,
      ...(err === undefined ? {} : { error: errorMessage(err) }),
    });
  };

  try {
    const result = await activeAttempt.run(attempt, fn);
    record("ok");
    return result;
  } catch (err) {
    record(isDenied(err) ? "denied" : "error", err);
    throw err;
  }
}
