import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceConfig, ShellSession } from "../src/islandSsh.js";

const mockOpenSession = vi.fn();
const mockCloseSession = vi.fn();
const mockProbeSession = vi.fn();

vi.mock("../src/islandSsh.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/islandSsh.js")>();
  return {
    ...actual,
    openSession: (...args: unknown[]) => mockOpenSession(...args),
    closeSession: (...args: unknown[]) => mockCloseSession(...args),
    probeSession: (...args: unknown[]) => mockProbeSession(...args),
  };
});

import {
  closeAllSessions,
  configureSessionPool,
  deviceLockKey,
  getSessionPoolSettings,
  pooledSessionCount,
  sessionPoolEnabledFromEnv,
  readLoginDevice,
  withDeviceLock,
  withReadSession,
  withSession,
} from "../src/core/session.js";

const DEV_A: DeviceConfig = {
  id: "a",
  host: "192.0.2.1",
  port: 22,
  username: "admin",
  authMethod: "password",
};
const DEV_A_ALIAS: DeviceConfig = { ...DEV_A, id: "a-alias", host: "192.0.2.1 " };
const DEV_B: DeviceConfig = { ...DEV_A, id: "b", host: "192.0.2.2" };

let opened: ShellSession[] = [];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

beforeEach(() => {
  vi.clearAllMocks();
  opened = [];
  mockOpenSession.mockImplementation(async () => {
    const session = { id: opened.length + 1, closed: false } as unknown as ShellSession;
    opened.push(session);
    return session;
  });
  mockCloseSession.mockImplementation((s: ShellSession) => {
    s.closed = true;
  });
  mockProbeSession.mockResolvedValue("Router#");
});

afterEach(() => {
  configureSessionPool({ enabled: false, idleTtlMs: 30_000 });
});

describe("per-device mutex", () => {
  it("serializes concurrent calls to the same router", async () => {
    const events: string[] = [];
    const task = (name: string, ms: number) => async () => {
      events.push(`${name}:start`);
      await sleep(ms);
      events.push(`${name}:end`);
      return name;
    };

    const results = await Promise.all([
      withSession(DEV_A, task("first", 40)),
      withSession(DEV_A, task("second", 5)),
      withSession(DEV_A_ALIAS, task("third", 5)),
    ]);

    expect(results).toEqual(["first", "second", "third"]);
    expect(events).toEqual([
      "first:start",
      "first:end",
      "second:start",
      "second:end",
      "third:start",
      "third:end",
    ]);
  });

  it("lets different routers run in parallel", async () => {
    const events: string[] = [];
    await Promise.all([
      withSession(DEV_A, async () => {
        events.push("a:start");
        await sleep(40);
        events.push("a:end");
      }),
      withSession(DEV_B, async () => {
        events.push("b:start");
        await sleep(5);
        events.push("b:end");
      }),
    ]);
    expect(events.indexOf("b:end")).toBeLessThan(events.indexOf("a:end"));
  });

  it("releases the lock when the callback throws", async () => {
    await expect(
      withSession(DEV_A, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(withSession(DEV_A, async () => "after")).resolves.toBe("after");
    expect(mockCloseSession).toHaveBeenCalledTimes(2);
  });

  it("releases the lock when opening the session fails", async () => {
    mockOpenSession.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    await expect(withSession(DEV_A, async () => "x")).rejects.toThrow("ECONNREFUSED");
    await expect(withSession(DEV_A, async () => "ok")).resolves.toBe("ok");
  });

  it("withDeviceLock keys by normalized host:port", async () => {
    expect(deviceLockKey({ host: " Router.LAN ", port: 2222 })).toBe("router.lan:2222");
    expect(deviceLockKey({ host: "192.0.2.1", port: 0 })).toBe("192.0.2.1:22");
    const order: number[] = [];
    await Promise.all([
      withDeviceLock("k", async () => {
        await sleep(20);
        order.push(1);
      }),
      withDeviceLock("k", async () => {
        order.push(2);
      }),
    ]);
    expect(order).toEqual([1, 2]);
  });
});

describe("idle session pool", () => {
  it("is off by default and closes every session", async () => {
    expect(getSessionPoolSettings().enabled).toBe(false);
    await withSession(DEV_A, async () => "x");
    await withSession(DEV_A, async () => "y");
    expect(mockOpenSession).toHaveBeenCalledTimes(2);
    expect(pooledSessionCount()).toBe(0);
  });

  it("reuses a healthy session after probing it", async () => {
    configureSessionPool({ enabled: true, idleTtlMs: 5_000 });
    const seen: ShellSession[] = [];
    await withSession(DEV_A, async (s) => seen.push(s));
    await withSession(DEV_A, async (s) => seen.push(s));
    expect(mockOpenSession).toHaveBeenCalledTimes(1);
    expect(mockProbeSession).toHaveBeenCalledTimes(1);
    expect(seen[0]).toBe(seen[1]);
    expect(pooledSessionCount()).toBe(1);
  });

  it("pools the admin and read-only logins separately and never mixes them", async () => {
    configureSessionPool({ enabled: true, idleTtlMs: 5_000 });
    const dev: DeviceConfig = { ...DEV_A, readOnlyLogin: { username: "user", authMethod: "password" } };
    const write1 = await withSession(dev, async (s) => s);
    const read1 = await withReadSession(dev, async (s) => s);
    const write2 = await withSession(dev, async (s) => s);
    const read2 = await withReadSession(dev, async (s) => s);
    expect(mockOpenSession).toHaveBeenCalledTimes(2);
    expect(write1).toBe(write2);
    expect(read1).toBe(read2);
    expect(read1).not.toBe(write1);
    expect(pooledSessionCount()).toBe(2);
    expect(mockOpenSession.mock.calls[1]?.[0]).toMatchObject({ username: "user", loginRole: "read" });
  });

  it("does not pool a session whose callback failed", async () => {
    configureSessionPool({ enabled: true });
    await expect(
      withSession(DEV_A, async () => {
        throw new Error("router said no");
      }),
    ).rejects.toThrow();
    expect(pooledSessionCount()).toBe(0);
    expect(mockCloseSession).toHaveBeenCalledTimes(1);
  });

  it("reconnects when the pooled session died", async () => {
    configureSessionPool({ enabled: true });
    await withSession(DEV_A, async () => "x");
    opened[0]!.closed = true;
    await withSession(DEV_A, async () => "y");
    expect(mockOpenSession).toHaveBeenCalledTimes(2);
    expect(mockProbeSession).not.toHaveBeenCalled();
  });

  it("reconnects when the probe fails", async () => {
    configureSessionPool({ enabled: true });
    await withSession(DEV_A, async () => "x");
    mockProbeSession.mockRejectedValueOnce(new Error("timeout"));
    await withSession(DEV_A, async () => "y");
    expect(mockOpenSession).toHaveBeenCalledTimes(2);
    expect(opened[0]!.closed).toBe(true);
  });

  it("never reuses a session left in interface context", async () => {
    configureSessionPool({ enabled: true });
    await withSession(DEV_A, async () => "x");
    mockProbeSession.mockResolvedValueOnce("Router(vlan10)#");
    await withSession(DEV_A, async () => "y");
    expect(mockOpenSession).toHaveBeenCalledTimes(2);
    expect(opened[0]!.closed).toBe(true);
  });

  it("does not pool a session marked broken", async () => {
    configureSessionPool({ enabled: true });
    await withSession(DEV_A, async (s) => {
      s.broken = true;
    });
    expect(pooledSessionCount()).toBe(0);
  });

  it("reconnects when the device settings changed", async () => {
    configureSessionPool({ enabled: true });
    await withSession(DEV_A, async () => "x");
    await withSession({ ...DEV_A, username: "ops" }, async () => "y");
    expect(mockOpenSession).toHaveBeenCalledTimes(2);
  });

  it("bypasses the pool when an explicit password is passed", async () => {
    configureSessionPool({ enabled: true });
    await withSession(DEV_A, async () => "x", "secret");
    expect(pooledSessionCount()).toBe(0);
    expect(mockOpenSession).toHaveBeenCalledWith(DEV_A, "secret");
  });

  it("closes idle sessions after the TTL", async () => {
    configureSessionPool({ enabled: true, idleTtlMs: 20 });
    await withSession(DEV_A, async () => "x");
    expect(pooledSessionCount()).toBe(1);
    await sleep(60);
    expect(pooledSessionCount()).toBe(0);
    expect(opened[0]!.closed).toBe(true);
  });

  it("closeAllSessions and disabling the pool close pooled sessions", async () => {
    configureSessionPool({ enabled: true });
    await withSession(DEV_A, async () => "x");
    await withSession(DEV_B, async () => "y");
    expect(pooledSessionCount()).toBe(2);
    closeAllSessions();
    expect(pooledSessionCount()).toBe(0);
    expect(opened.every((s) => s.closed)).toBe(true);

    await withSession(DEV_A, async () => "z");
    configureSessionPool({ enabled: false });
    expect(pooledSessionCount()).toBe(0);
  });

  it("reads ISLAND_SSH_POOL", () => {
    expect(sessionPoolEnabledFromEnv({})).toBe(true);
    expect(sessionPoolEnabledFromEnv({ ISLAND_SSH_POOL: "on" })).toBe(true);
    for (const off of ["off", "OFF", "false", "0", "no"]) {
      expect(sessionPoolEnabledFromEnv({ ISLAND_SSH_POOL: off })).toBe(false);
    }
  });
});

describe("read-only login device", () => {
  it("swaps only the login; without readOnlyLogin the device is unchanged", () => {
    expect(readLoginDevice(DEV_A)).toBe(DEV_A);
    const dev: DeviceConfig = {
      ...DEV_A,
      hostKeyFingerprint: "SHA256:abc",
      readOnlyLogin: { username: "user", authMethod: "key", privateKeyPath: "/k" },
    };
    expect(readLoginDevice(dev)).toEqual({
      id: "a",
      host: "192.0.2.1",
      port: 22,
      hostKeyFingerprint: "SHA256:abc",
      description: undefined,
      username: "user",
      authMethod: "key",
      privateKeyPath: "/k",
      loginRole: "read",
    });
  });

  it("shares the router lock with admin sessions", () => {
    const dev: DeviceConfig = { ...DEV_A, readOnlyLogin: { username: "user", authMethod: "password" } };
    expect(deviceLockKey(readLoginDevice(dev))).toBe(deviceLockKey(dev));
  });
});
