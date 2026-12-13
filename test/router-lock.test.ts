import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Client, ClientChannel } from "ssh2";
import type { DeviceConfig, ShellSession } from "../src/islandSsh.js";

const mockOpenSession = vi.fn();
const mockCloseSession = vi.fn();

vi.mock("../src/islandSsh.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/islandSsh.js")>();
  return {
    ...actual,
    openSession: (...args: unknown[]) => mockOpenSession(...args),
    closeSession: (...args: unknown[]) => mockCloseSession(...args),
  };
});

import { auditWriteAttempt } from "../src/core/audit.js";
import {
  configureRouterLock,
  lockFileName,
  resetRouterLock,
  RouterBusyError,
  withRouterLock,
  type RouterLockHolder,
} from "../src/core/routerLock.js";
import { withSession } from "../src/core/session.js";

const KEY = "192.0.2.1:22";
let dir: string;
let children: ChildProcess[];

function lockPath(key = KEY): string {
  return path.join(dir, lockFileName(key));
}

function holder(overrides: Partial<RouterLockHolder> = {}): RouterLockHolder {
  return {
    pid: process.pid,
    hostname: os.hostname(),
    program: "island-axi",
    purpose: "update",
    acquiredAt: "2026-12-13T01:00:00.000Z",
    token: "other-token",
    ...overrides,
  };
}

function writeLock(h: RouterLockHolder, ageMs = 0): void {
  fs.writeFileSync(lockPath(), JSON.stringify(h));
  if (ageMs > 0) {
    const old = new Date(Date.now() - ageMs);
    fs.utimesSync(lockPath(), old, old);
  }
}

/** A real, separate, live process to stand in for "another Island program". */
function spawnIdleChild(): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  children.push(child);
  return child;
}

function dirEntries(): string[] {
  return fs.readdirSync(dir);
}

// Directory listing and fd-based stat: no path-based check-then-use in tests.
function lockExists(): boolean {
  return dirEntries().includes(path.basename(lockPath()));
}

function lockMtime(): number {
  const fd = fs.openSync(lockPath(), "r");
  try {
    return fs.fstatSync(fd).mtimeMs;
  } finally {
    fs.closeSync(fd);
  }
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "island-lock-test-"));
  children = [];
  resetRouterLock();
  configureRouterLock({ enabled: true, dir, waitMs: 2_000, staleMs: 30_000, heartbeatMs: 1_000 });
});

afterEach(() => {
  for (const child of children) child.kill();
  resetRouterLock();
  configureRouterLock({ enabled: false });
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("cross-process router lock", () => {
  it("creates an owner-only lock file naming the holder while held, and removes it after", async () => {
    configureRouterLock({ owner: "island-mcp-server" });
    let seen: RouterLockHolder | undefined;
    let mode = 0;
    await auditWriteAttempt({ surface: "mcp", action: "set_led" }, () =>
      withRouterLock(KEY, async () => {
        const fd = fs.openSync(lockPath(), "r");
        try {
          seen = JSON.parse(fs.readFileSync(fd, "utf8")) as RouterLockHolder;
          mode = fs.fstatSync(fd).mode & 0o777;
        } finally {
          fs.closeSync(fd);
        }
      }),
    );
    expect(seen).toMatchObject({ pid: process.pid, program: "island-mcp-server", purpose: "set_led" });
    if (process.platform !== "win32") expect(mode).toBe(0o600);
    expect(dirEntries()).toEqual([]);
  });

  it("waits for a live holder in another process, then fails with a clear busy error", async () => {
    configureRouterLock({ waitMs: 300 });
    const child = spawnIdleChild();
    writeLock(holder({ pid: child.pid! }));
    const fn = vi.fn(async () => "ran");

    const started = Date.now();
    const err = (await withRouterLock(KEY, fn).catch((e: unknown) => e)) as RouterBusyError;
    expect(err).toBeInstanceOf(RouterBusyError);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(err.message).toContain(`island-axi (pid ${child.pid}`);
    expect(err.message).toContain("update");
    expect(err.message).toContain(lockPath());
    expect(fn).not.toHaveBeenCalled();
    // The other program's lock is left alone.
    expect(lockExists()).toBe(true);
  });

  it("runs as soon as the other process releases the lock", async () => {
    writeLock(holder({ pid: spawnIdleChild().pid! }));
    setTimeout(() => fs.rmSync(lockPath()), 200);
    const started = Date.now();
    await expect(withRouterLock(KEY, async () => "ran")).resolves.toBe("ran");
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
  });

  it("takes over a lock whose holder process has exited (same machine)", async () => {
    const child = spawnIdleChild();
    const pid = child.pid!;
    await new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.kill();
    });
    writeLock(holder({ pid }));
    await expect(withRouterLock(KEY, async () => "ran")).resolves.toBe("ran");
    expect(dirEntries()).toEqual([]);
  });

  it("takes over a lock whose heartbeat stopped, even from another machine", async () => {
    writeLock(holder({ hostname: "some-other-host", pid: 1 }), 60_000);
    await expect(withRouterLock(KEY, async () => "ran")).resolves.toBe("ran");
  });

  it("does not take over a fresh lock from another machine", async () => {
    configureRouterLock({ waitMs: 200 });
    writeLock(holder({ hostname: "some-other-host", pid: 1 }));
    await expect(withRouterLock(KEY, async () => "ran")).rejects.toBeInstanceOf(RouterBusyError);
  });

  it("treats a half-written lock as held until it goes stale", async () => {
    configureRouterLock({ waitMs: 200 });
    fs.writeFileSync(lockPath(), "");
    await expect(withRouterLock(KEY, async () => "ran")).rejects.toBeInstanceOf(RouterBusyError);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath(), old, old);
    await expect(withRouterLock(KEY, async () => "ran")).resolves.toBe("ran");
  });

  it("keeps the lock fresh with a heartbeat during long operations", async () => {
    configureRouterLock({ heartbeatMs: 20 });
    let first = 0;
    let later = 0;
    await withRouterLock(KEY, async () => {
      first = lockMtime();
      await new Promise((r) => setTimeout(r, 120));
      later = lockMtime();
    });
    expect(later).toBeGreaterThan(first);
  });

  it("never deletes a lock that another program took over in the meantime", async () => {
    await withRouterLock(KEY, async () => {
      // Simulate our lock being judged stale and replaced by another program.
      writeLock(holder({ token: "someone-else" }));
    });
    const fd = fs.openSync(lockPath(), "r");
    try {
      expect(JSON.parse(fs.readFileSync(fd, "utf8"))).toMatchObject({ token: "someone-else" });
    } finally {
      fs.closeSync(fd);
    }
  });

  it("releases the lock when the operation throws", async () => {
    await expect(
      withRouterLock(KEY, async () => {
        throw new Error("router rejected");
      }),
    ).rejects.toThrow("router rejected");
    expect(dirEntries()).toEqual([]);
  });

  it("uses one lock per router: different routers do not wait for each other", async () => {
    configureRouterLock({ waitMs: 0 });
    writeLock(holder({ pid: spawnIdleChild().pid! }));
    await expect(withRouterLock("192.0.2.2:22", async () => "ran")).resolves.toBe("ran");
    expect(lockFileName("fe80::1:22")).toMatch(/^fe80__1_22-[0-9a-f]{8}\.lock$/);
    expect(lockFileName("a:b")).not.toBe(lockFileName("a_b"));
  });

  it("continues without the cross-process lock (one warning) when the directory is unusable", async () => {
    const notADir = path.join(dir, "file");
    fs.writeFileSync(notADir, "x");
    configureRouterLock({ dir: path.join(notADir, "locks") });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await expect(withRouterLock(KEY, async () => "ran")).resolves.toBe("ran");
    await expect(withRouterLock(KEY, async () => "again")).resolves.toBe("again");
    const warnings = stderr.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("router lock"));
    expect(warnings).toHaveLength(1);
  });

  it("rejects an ISLAND_LOCK_DIR outside the working or home directory (and keeps working)", async () => {
    resetRouterLock();
    configureRouterLock({ enabled: true, waitMs: 0 });
    vi.stubEnv("ISLAND_LOCK_DIR", "/etc/island-locks");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await expect(withRouterLock(KEY, async () => "ran")).resolves.toBe("ran");
      expect(stderr.mock.calls.map((c) => String(c[0])).join("")).toContain("cannot use the router lock directory");
      expect(fs.readdirSync("/etc")).not.toContain("island-locks");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("withSession holds the cross-process lock", () => {
  const DEV: DeviceConfig = { id: "edge", host: "192.0.2.1", port: 22, username: "admin", authMethod: "password" };

  function fakeSession(): ShellSession {
    return { conn: {} as Client, channel: {} as ClientChannel };
  }

  it("does not open SSH while another program holds the router", async () => {
    configureRouterLock({ waitMs: 200 });
    writeLock(holder({ pid: spawnIdleChild().pid! }));
    await expect(withSession(DEV, async () => "ran")).rejects.toBeInstanceOf(RouterBusyError);
    expect(mockOpenSession).not.toHaveBeenCalled();
  });

  it("holds the lock for the whole session and releases it afterwards", async () => {
    mockOpenSession.mockResolvedValue(fakeSession());
    const during = await withSession(DEV, async () => lockExists());
    expect(during).toBe(true);
    expect(dirEntries()).toEqual([]);
    expect(mockCloseSession).toHaveBeenCalledTimes(1);
  });
});

describe("busy errors on each surface", () => {
  const busy = () => new RouterBusyError(KEY, holder({ pid: 4242 }), "/tmp/x.lock", 60_000);

  it("island-axi reports ROUTER_BUSY", async () => {
    const { callCore } = await import("../src/cli/session.js");
    const err = (await callCore(async () => {
      throw busy();
    }).catch((e: unknown) => e)) as { code?: string; message: string };
    expect(err.code).toBe("ROUTER_BUSY");
    expect(err.message).toContain("pid 4242");
  });

  it("MCP returns isError with router_busy", async () => {
    const { asErrorPayload } = await import("../src/mcpServer.js");
    const result = asErrorPayload("status", busy());
    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0]!.text) as Record<string, unknown>;
    expect(payload.router_busy).toBe(true);
    expect(String(payload.error)).toContain("Waited 60s");
  });
});
