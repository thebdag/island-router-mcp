import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceConfig, ShellSession } from "../src/islandSsh.js";

const mockOpenSession = vi.fn();
const mockCloseSession = vi.fn();
const mockRunCommand = vi.fn();

vi.mock("../src/islandSsh.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/islandSsh.js")>();
  return {
    ...actual,
    openSession: (...args: unknown[]) => mockOpenSession(...args),
    closeSession: (...args: unknown[]) => mockCloseSession(...args),
    runCommand: (...args: unknown[]) => mockRunCommand(...args),
    // The real runCommands calls the module's own runCommand, which the mock above cannot reach.
    runCommands: async (session: unknown, commands: Array<{ cmd: string; waitMs?: number }>) => {
      const out: Record<string, string> = {};
      for (const c of commands) out[c.cmd] = (await mockRunCommand(session, c.cmd, c.waitMs)) as string;
      return out;
    },
  };
});

import { callCore } from "../src/cli/session.js";
import { dispatchConfigure } from "../src/core/configure.js";
import { dispatchQuery } from "../src/core/query.js";
import { findReadError, RouterReadError, runRead, runReads } from "../src/core/reads.js";

const DEV: DeviceConfig = {
  id: "r1",
  host: "192.0.2.1",
  port: 22,
  username: "admin",
  authMethod: "password",
};
const DEV_WITH_READ: DeviceConfig = {
  ...DEV,
  readOnlyLogin: { username: "user", authMethod: "password" },
};

const ADMIN_SESSION = { loginRole: "admin" } as unknown as ShellSession;
const READ_SESSION = { loginRole: "read" } as unknown as ShellSession;

beforeEach(() => {
  vi.clearAllMocks();
  mockOpenSession.mockImplementation(async (device: DeviceConfig) =>
    device.loginRole === "read" ? READ_SESSION : ADMIN_SESSION,
  );
  mockRunCommand.mockResolvedValue("");
});

describe("findReadError", () => {
  it("flags a CLI error on the first line, after an optional caret marker", () => {
    expect(findReadError("% Unknown command")).toBe("% Unknown command");
    expect(findReadError("\r\n   ^\r\n% Invalid input detected at '^' marker.")).toBe(
      "% Invalid input detected at '^' marker.",
    );
  });

  it("does not flag normal output that mentions errors", () => {
    expect(findReadError("")).toBeNull();
    expect(findReadError("Jan 01 00:00 dhcpd: lease failed\nerror: retrying")).toBeNull();
    expect(findReadError("interface en0 up\n% later line")).toBeNull();
  });
});

describe("runRead / runReads", () => {
  it("returns output and throws RouterReadError with a hint on the read-only login", async () => {
    mockRunCommand.mockResolvedValueOnce("Version 4.1");
    await expect(runRead(ADMIN_SESSION, "show version", 2000)).resolves.toBe("Version 4.1");
    expect(mockRunCommand).toHaveBeenCalledWith(ADMIN_SESSION, "show version", 2000);

    mockRunCommand.mockResolvedValueOnce("% Permission denied");
    const err = (await runRead(READ_SESSION, "show running-config").catch((e: unknown) => e)) as RouterReadError;
    expect(err).toBeInstanceOf(RouterReadError);
    expect(err.readOnlyLogin).toBe(true);
    expect(err.message).toContain("Router refused 'show running-config': % Permission denied");
    expect(err.message).toContain("readOnlyLogin");

    mockRunCommand.mockResolvedValueOnce("% Unknown command");
    const adminErr = (await runRead(ADMIN_SESSION, "show nope").catch((e: unknown) => e)) as RouterReadError;
    expect(adminErr.readOnlyLogin).toBe(false);
    expect(adminErr.message).not.toContain("readOnlyLogin");
  });

  it("checks every command in a batch", async () => {
    mockRunCommand.mockImplementation(async (_s: unknown, cmd: string) =>
      cmd === "show vpns" ? "% Permission denied" : `ok ${cmd}`,
    );
    await expect(
      runReads(READ_SESSION, [{ cmd: "show version", waitMs: 2000 }, { cmd: "show vpns" }]),
    ).rejects.toThrow(/Router refused 'show vpns'/);
    await expect(runReads(READ_SESSION, [{ cmd: "show version" }])).resolves.toEqual({
      "show version": "ok show version",
    });
  });
});

describe("reads use the read-only login; writes keep admin", () => {
  it("queries open the read-only login when the device has one", async () => {
    await dispatchQuery(DEV_WITH_READ, { action: "routes" });
    expect(mockOpenSession).toHaveBeenCalledTimes(1);
    expect(mockOpenSession.mock.calls[0]?.[0]).toMatchObject({ username: "user", loginRole: "read" });

    await dispatchQuery(DEV, { action: "routes" });
    expect(mockOpenSession.mock.calls[1]?.[0]).toBe(DEV);
  });

  it("writes log in as admin even when a read-only login is configured", async () => {
    await dispatchConfigure(DEV_WITH_READ, { action: "set_hostname", hostname: "edge" });
    expect(mockOpenSession.mock.calls[0]?.[0]).toBe(DEV_WITH_READ);
    expect(mockOpenSession.mock.calls[0]?.[0]).not.toHaveProperty("loginRole");
  });

  it("a refused read is an error, not an empty result", async () => {
    mockRunCommand.mockResolvedValue("% Permission denied");
    await expect(dispatchQuery(DEV_WITH_READ, { action: "routes" })).rejects.toBeInstanceOf(RouterReadError);
  });
});

describe("surfaces explain a refused read", () => {
  const refused = () => new RouterReadError("show running-config", "% Permission denied", true);

  it("island-axi maps it to ROUTER_REJECTED with the readOnlyLogin hint", async () => {
    const err = (await callCore(async () => {
      throw refused();
    }).catch((e: unknown) => e)) as { code?: string; help?: string[] };
    expect(err.code).toBe("ROUTER_REJECTED");
    expect(JSON.stringify(err)).toContain("readOnlyLogin");
  });

  it("MCP returns isError with router_refused", async () => {
    const { asErrorPayload } = await import("../src/mcpServer.js");
    const result = asErrorPayload("config", refused());
    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0]!.text) as Record<string, unknown>;
    expect(payload).toMatchObject({ router_refused: true, read_only_login: true });
  });
});
