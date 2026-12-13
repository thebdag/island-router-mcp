/**
 * Cross-process router lock.
 *
 * The mutex in `session.ts` only orders calls inside one program. This lock file
 * makes separate programs (island-axi, the MCP server, the ADK agents, the
 * installer) take turns on the same router (host:port) too.
 *
 * - One file per router in `~/.island-router/locks` (`ISLAND_LOCK_DIR` overrides),
 *   created with O_EXCL so only one program can hold it.
 * - The holder touches the file every few seconds. A lock whose holder process
 *   is gone (same machine), or whose heartbeat stopped, is stale and taken over.
 * - A waiter polls for up to 60 s, then fails with `RouterBusyError` naming the holder.
 * - If the lock directory can't be used (read-only home, rejected path), calls
 *   continue with the in-process mutex only, after one stderr warning. Never stdout.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDefaultConfigRoot } from "../devices.js";
import { resolveLocalPath } from "../safePath.js";
import { currentAuditAction } from "./audit.js";

export interface RouterLockHolder {
  pid: number;
  hostname: string;
  /** Program name, e.g. `island-axi` or `island-mcp-server`. */
  program: string;
  /** Configure action in progress, or `read`. */
  purpose: string;
  acquiredAt: string;
  token: string;
}

export interface RouterLockOptions {
  enabled?: boolean;
  /** Lock directory. Set programmatically it is used as-is; `ISLAND_LOCK_DIR` is path-confined. */
  dir?: string;
  /** How long to wait for a busy router before failing (default 60 s). */
  waitMs?: number;
  /** A lock whose file was not touched for this long is stale (default 30 s). */
  staleMs?: number;
  /** How often the holder touches its lock file (default 5 s). */
  heartbeatMs?: number;
  /** Program name recorded in the lock (default: script name). */
  owner?: string;
}

const DEFAULTS = {
  enabled: true,
  waitMs: 60_000,
  staleMs: 30_000,
  heartbeatMs: 5_000,
};

const settings: {
  enabled: boolean;
  dir?: string;
  waitMs: number;
  staleMs: number;
  heartbeatMs: number;
  owner?: string;
} = { ...DEFAULTS };

/** Change lock settings (entrypoints set `owner`; tests set `dir` and timings). */
export function configureRouterLock(options: RouterLockOptions): void {
  if (options.enabled !== undefined) settings.enabled = options.enabled;
  if (options.dir !== undefined) settings.dir = options.dir;
  if (options.waitMs !== undefined) settings.waitMs = Math.max(0, options.waitMs);
  if (options.staleMs !== undefined) settings.staleMs = Math.max(1, options.staleMs);
  if (options.heartbeatMs !== undefined) settings.heartbeatMs = Math.max(1, options.heartbeatMs);
  if (options.owner !== undefined) settings.owner = options.owner;
}

/** Restore defaults (tests). */
export function resetRouterLock(): void {
  Object.assign(settings, DEFAULTS, { dir: undefined, owner: undefined });
  lastWarning = undefined;
}

/** Another program is using the router and did not finish within the wait. */
export class RouterBusyError extends Error {
  readonly routerKey: string;
  readonly holder: RouterLockHolder | null;
  readonly lockFile: string;

  constructor(routerKey: string, holder: RouterLockHolder | null, lockFile: string, waitedMs: number) {
    const who = holder
      ? `${holder.program} (pid ${holder.pid} on ${holder.hostname}, ${holder.purpose}) has been using it since ${holder.acquiredAt}`
      : "another program is using it";
    super(
      `Router ${routerKey} is busy: ${who}. Waited ${Math.round(waitedMs / 1000)}s. ` +
        `Try again when it finishes. If no Island Router program is running, delete ${lockFile}.`,
    );
    this.name = "RouterBusyError";
    this.routerKey = routerKey;
    this.holder = holder;
    this.lockFile = lockFile;
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

let lastWarning: string | undefined;

function warnOnce(message: string): void {
  if (message === lastWarning) return;
  lastWarning = message;
  process.stderr.write(`[island-router] warning: ${message}\n`);
}

function programName(): string {
  if (settings.owner) return settings.owner;
  const script = process.argv[1];
  return script ? path.basename(script).replace(/\.[cm]?js$/, "") : "node";
}

function lockDir(): string {
  if (settings.dir) return settings.dir;
  const raw = process.env["ISLAND_LOCK_DIR"]?.trim();
  if (raw) return resolveLocalPath(raw, "ISLAND_LOCK_DIR");
  return path.join(getDefaultConfigRoot(), "locks");
}

/** `192.168.2.1:22` → `192.168.2.1_22-1a2b3c4d.lock` (hash keeps odd hosts distinct). */
export function lockFileName(routerKey: string): string {
  const readable = routerKey.replace(/[^a-z0-9.-]/gi, "_").slice(0, 64);
  const hash = crypto.createHash("sha256").update(routerKey).digest("hex").slice(0, 8);
  return `${readable}-${hash}.lock`;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to another user.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

interface LockState {
  holder: RouterLockHolder | null;
  mtimeMs: number;
}

/** Read the current lock, or null if it no longer exists. */
function readLock(file: string): LockState | null {
  let raw: string;
  let mtimeMs: number;
  try {
    // One fd for both, so the content and the timestamp belong to the same file.
    const fd = fs.openSync(file, "r");
    try {
      raw = fs.readFileSync(fd, "utf8");
      mtimeMs = fs.fstatSync(fd).mtimeMs;
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  let holder: RouterLockHolder | null = null;
  try {
    const parsed = JSON.parse(raw) as Partial<RouterLockHolder>;
    if (typeof parsed.pid === "number" && typeof parsed.token === "string") {
      holder = parsed as RouterLockHolder;
    }
  } catch {
    // Empty or half-written (the holder crashed while creating it): judged by age.
  }
  return { holder, mtimeMs };
}

function isStale(state: LockState): boolean {
  if (Date.now() - state.mtimeMs > settings.staleMs) return true;
  const { holder } = state;
  return holder !== null && holder.hostname === os.hostname() && !pidAlive(holder.pid);
}

/** Remove a stale lock, but only if it is still the one we judged stale. */
function removeIfUnchanged(file: string, seen: LockState): void {
  const now = readLock(file);
  if (!now) return;
  if (now.holder?.token !== seen.holder?.token || now.mtimeMs !== seen.mtimeMs) return;
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─── Held locks ──────────────────────────────────────────────────────────────

interface HeldLock {
  file: string;
  token: string;
  heartbeat: ReturnType<typeof setInterval>;
}

const held = new Set<HeldLock>();
let exitHookInstalled = false;

function releaseSync(lock: HeldLock): void {
  clearInterval(lock.heartbeat);
  held.delete(lock);
  try {
    const state = readLock(lock.file);
    if (state?.holder?.token === lock.token) fs.unlinkSync(lock.file);
  } catch {
    // Best effort: a lock we cannot remove goes stale once its heartbeat stops.
  }
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const lock of [...held]) releaseSync(lock);
  });
}

function tryCreate(file: string, holder: RouterLockHolder): boolean {
  let fd: number;
  try {
    fd = fs.openSync(file, "wx", 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try {
    fs.writeSync(fd, JSON.stringify(holder));
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

/** Acquire the lock for `routerKey`, or return null when the lock directory is unusable. */
async function acquire(routerKey: string): Promise<HeldLock | null> {
  let file: string;
  try {
    const dir = lockDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    file = path.join(dir, lockFileName(routerKey));
  } catch (err) {
    const reason = (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err));
    warnOnce(`cannot use the router lock directory (${reason}); other Island Router programs are not kept from using the router at the same time`);
    return null;
  }

  const started = Date.now();
  let delay = 50;
  let lastHolder: RouterLockHolder | null = null;

  for (;;) {
    const holder: RouterLockHolder = {
      pid: process.pid,
      hostname: os.hostname(),
      program: programName(),
      purpose: currentAuditAction() ?? "read",
      acquiredAt: new Date().toISOString(),
      token: crypto.randomUUID(),
    };

    try {
      if (tryCreate(file, holder)) {
        const lock: HeldLock = {
          file,
          token: holder.token,
          heartbeat: setInterval(() => {
            try {
              const now = new Date();
              fs.utimesSync(file, now, now);
            } catch {
              // Lock file removed underneath us; release() checks the token.
            }
          }, settings.heartbeatMs),
        };
        lock.heartbeat.unref?.();
        held.add(lock);
        installExitHook();
        return lock;
      }
      const state = readLock(file);
      if (state === null) continue; // released between our attempts: retry now
      if (isStale(state)) {
        removeIfUnchanged(file, state);
        continue;
      }
      lastHolder = state.holder;
    } catch (err) {
      const reason = (err as NodeJS.ErrnoException).code ?? "error";
      warnOnce(`cannot use router lock file ${file} (${reason}); other Island Router programs are not kept from using the router at the same time`);
      return null;
    }

    const elapsed = Date.now() - started;
    if (elapsed >= settings.waitMs) {
      throw new RouterBusyError(routerKey, lastHolder, file, elapsed);
    }
    await sleep(Math.min(delay, settings.waitMs - elapsed));
    delay = Math.min(delay * 2, 1_000);
  }
}

/**
 * Run `fn` while holding the cross-process lock for `routerKey` (`host:port`).
 * Waits up to `waitMs` for another program to finish, then throws `RouterBusyError`.
 */
export async function withRouterLock<T>(routerKey: string, fn: () => Promise<T>): Promise<T> {
  if (!settings.enabled) return fn();
  const lock = await acquire(routerKey);
  try {
    return await fn();
  } finally {
    if (lock) releaseSync(lock);
  }
}
