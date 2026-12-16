/**
 * Shared SSH session helper for the Island Router core.
 * Surfaces (MCP / AXI) may wrap errors for their own protocols.
 *
 * - Per-router async mutex: calls to the same router (host:port) run one at a
 *   time, so concurrent writes can never interleave or race on `write memory`.
 * - Cross-process lock (`routerLock.ts`): other Island Router programs on this
 *   machine wait for the same router too (up to 60 s, then `RouterBusyError`).
 * - Reads (`withReadSession`) connect with the device's read-only login when it
 *   has one, so the router itself refuses changes on those connections.
 * - Optional idle session pool (off by default; the long-running MCP server turns
 *   it on). A session is reused only when its last use succeeded, it is still
 *   open, and a probe shows it back at the global prompt. Anything else is closed.
 */

import {
  closeSession,
  isSessionOpen,
  isSubContextPrompt,
  openSession,
  probeSession,
  type DeviceConfig,
  type ShellSession,
} from "../islandSsh.js";
import { withRouterLock } from "./routerLock.js";

// ─── Per-router mutex ────────────────────────────────────────────────────────

const deviceLocks = new Map<string, Promise<void>>();

/** Lock key: one router = one host:port, whatever device id points at it. */
export function deviceLockKey(device: Pick<DeviceConfig, "host" | "port">): string {
  return `${device.host.trim().toLowerCase()}:${device.port || 22}`;
}

/** Run `fn` while holding the lock for `key`. Waiters run in FIFO order. */
export async function withDeviceLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = deviceLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  deviceLocks.set(key, tail);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (deviceLocks.get(key) === tail) {
      deviceLocks.delete(key);
    }
  }
}

// ─── Idle session pool ───────────────────────────────────────────────────────

export interface SessionPoolOptions {
  enabled?: boolean;
  /** Close a pooled session after this long unused (default 30s). */
  idleTtlMs?: number;
}

interface PooledSession {
  session: ShellSession;
  /** Device settings the session was opened with; a change means reconnect. */
  identity: string;
  idleTimer: ReturnType<typeof setTimeout>;
}

const DEFAULT_IDLE_TTL_MS = 30_000;

const poolSettings = { enabled: false, idleTtlMs: DEFAULT_IDLE_TTL_MS };
const pool = new Map<string, PooledSession>();

/** `ISLAND_SSH_POOL=off|false|0|no` disables pooling. Anything else (or unset) leaves it on. */
export function sessionPoolEnabledFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env["ISLAND_SSH_POOL"]?.trim().toLowerCase();
  return !(raw === "off" || raw === "false" || raw === "0" || raw === "no");
}

/** Turn pooling on or off. Turning it off closes any pooled sessions. */
export function configureSessionPool(options: SessionPoolOptions): void {
  if (options.idleTtlMs !== undefined) {
    poolSettings.idleTtlMs = Math.max(1, options.idleTtlMs);
  }
  if (options.enabled !== undefined) {
    poolSettings.enabled = options.enabled;
    if (!options.enabled) closeAllSessions();
  }
}

export function getSessionPoolSettings(): Readonly<{ enabled: boolean; idleTtlMs: number }> {
  return { ...poolSettings };
}

/** Number of idle sessions currently pooled (for tests / diagnostics). */
export function pooledSessionCount(): number {
  return pool.size;
}

/** Close every pooled session (call on shutdown). */
export function closeAllSessions(): void {
  for (const [key, entry] of pool) {
    clearTimeout(entry.idleTimer);
    pool.delete(key);
    closeSession(entry.session);
  }
}

function deviceIdentity(device: DeviceConfig): string {
  return JSON.stringify([
    device.id,
    device.host,
    device.port,
    device.username,
    device.authMethod,
    device.privateKeyPath ?? null,
    device.hostKeyFingerprint ?? null,
    device.loginRole ?? "admin",
  ]);
}

function takePooled(key: string): PooledSession | undefined {
  const entry = pool.get(key);
  if (!entry) return undefined;
  pool.delete(key);
  clearTimeout(entry.idleTimer);
  return entry;
}

function returnToPool(key: string, identity: string, session: ShellSession): void {
  const idleTimer = setTimeout(() => {
    if (pool.get(key)?.session === session) {
      pool.delete(key);
    }
    closeSession(session);
  }, poolSettings.idleTtlMs);
  // Never keep the process alive just for an idle timer.
  idleTimer.unref?.();
  pool.set(key, { session, identity, idleTimer });
}

/** Reuse a pooled session if it is healthy and at the global prompt; else close it. */
async function reusePooled(key: string, identity: string): Promise<ShellSession | undefined> {
  const entry = takePooled(key);
  if (!entry) return undefined;

  const { session } = entry;
  if (entry.identity !== identity || !isSessionOpen(session) || session.broken) {
    closeSession(session);
    return undefined;
  }
  try {
    const prompt = await probeSession(session);
    if (isSubContextPrompt(prompt) || (session.prompt && prompt !== session.prompt.trim())) {
      // Left in interface context (or renamed since): never hand that to the next caller.
      closeSession(session);
      return undefined;
    }
    return session;
  } catch {
    closeSession(session);
    return undefined;
  }
}

// ─── withSession ─────────────────────────────────────────────────────────────

/**
 * Run `fn` with an open shell session to `device`, serialized per router.
 * The session is closed afterwards (or kept for reuse when pooling is on and
 * `fn` succeeded). An explicit `password` always opens a fresh, unpooled session.
 */
export async function withSession<T>(
  device: DeviceConfig,
  fn: (session: ShellSession) => Promise<T>,
  password?: string,
): Promise<T> {
  const key = deviceLockKey(device);

  // In-process FIFO first, then the cross-process file lock.
  return withDeviceLock(key, () => withRouterLock(key, async () => {
    const usePool = poolSettings.enabled && password === undefined;
    const identity = deviceIdentity(device);
    // One idle session per login: a read-only session is never handed to a write.
    const poolKey = `${key}#${device.loginRole ?? "admin"}`;

    const session =
      (usePool ? await reusePooled(poolKey, identity) : undefined) ??
      (await openSession(device, password));

    let succeeded = false;
    try {
      const result = await fn(session);
      succeeded = true;
      return result;
    } finally {
      const keep =
        succeeded &&
        usePool &&
        poolSettings.enabled &&
        isSessionOpen(session) &&
        !session.broken;
      if (keep) {
        returnToPool(poolKey, identity, session);
      } else {
        closeSession(session);
      }
    }
  }));
}

// ─── Read-only login ─────────────────────────────────────────────────────────

/**
 * The connection settings reads use: the device's read-only login when it has
 * one (password from `router:<id>:read` / ROUTER_READ_PASS), else the device as is.
 */
export function readLoginDevice(device: DeviceConfig): DeviceConfig {
  const login = device.readOnlyLogin;
  if (!login) return device;
  return {
    id: device.id,
    host: device.host,
    port: device.port,
    hostKeyFingerprint: device.hostKeyFingerprint,
    description: device.description,
    username: login.username,
    authMethod: login.authMethod,
    privateKeyPath: login.privateKeyPath,
    loginRole: "read",
  };
}

/** `withSession` for read-only work: uses the read-only login when configured. */
export function withReadSession<T>(
  device: DeviceConfig,
  fn: (session: ShellSession) => Promise<T>,
): Promise<T> {
  return withSession(readLoginDevice(device), fn);
}
