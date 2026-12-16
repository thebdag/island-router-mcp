import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceConfig, ShellSession } from "../src/islandSsh.js";

const mockOpenSession = vi.fn();
const mockCloseSession = vi.fn();
const mockRunCommand = vi.fn();

vi.mock("../src/islandSsh.js", () => ({
  openSession: (...args: unknown[]) => mockOpenSession(...args),
  closeSession: (...args: unknown[]) => mockCloseSession(...args),
  runCommand: (...args: unknown[]) => mockRunCommand(...args),
  runCommands: vi.fn(),
}));

import { assertCliSuccess, CliCommandError, findCliError, isHarmlessReply, UnknownOutcomeError } from "../src/core/cliErrors.js";
import { dispatchConfigure, VlanPartialFailureError, type ConfigureParams } from "../src/core/configure.js";

const DEV: DeviceConfig = {
  id: "island-test",
  host: "192.0.2.1",
  port: 22,
  username: "admin",
  authMethod: "password",
};

let session: ShellSession;
/** Commands that should get a CLI error reply, mapped to that reply. */
let failures: Map<string, string>;

function sentCommands(): string[] {
  return mockRunCommand.mock.calls.map((call) => call[1] as string);
}

beforeEach(() => {
  vi.clearAllMocks();
  session = { closed: false } as unknown as ShellSession;
  failures = new Map();
  mockOpenSession.mockResolvedValue(session);
  mockRunCommand.mockImplementation(async (_s: unknown, cmd: string) => {
    const failure = failures.get(cmd);
    if (failure !== undefined) return failure;
    if (cmd === "write memory") return "Configuration saved";
    if (cmd === "show ip dhcp-reservations") return "192.0.2.10 aa:bb:cc:dd:ee:01";
    return "";
  });
});

describe("findCliError / assertCliSuccess", () => {
  it("flags Island Router error replies", () => {
    for (const output of [
      "% Unknown command",
      "  % Incomplete command",
      "% Invalid input detected at '^' marker.",
      "Error: interface not found",
      "Invalid address",
      "Ambiguous command: 'sh'",
      "Unknown command 'foo'",
      "Incomplete command",
      "Save failed: read-only filesystem",
      "line one\n% Unknown command",
      "Permission denied",
      "Cannot write startup-config: No space left on device",
      "Flash is full",
      "startup-config is read-only",
      "Operation not permitted",
      "Update cancelled",
      "12 packages, 1 failed",
      "Verifying block 0 failed",
    ]) {
      expect(findCliError(output), output).not.toBeNull();
    }
  });

  it("accepts normal output", () => {
    for (const output of [
      "",
      "OK",
      "Building configuration...\n[OK]",
      "Configuration saved",
      "cpu 5%",
      "0 errors",
      "Island Router firmware version 4.1.0",
      "Installed 4.2.0: 12 packages, 0 failed",
      "12 installed and 0 packages failed",
    ]) {
      expect(findCliError(output), output).toBeNull();
    }
  });

  it("knows only plain confirmations as harmless", () => {
    for (const output of ["", "\n", "OK", "[OK]", "Building configuration...\n[OK]", "Configuration saved.", "Done"]) {
      expect(isHarmlessReply(output), output).toBe(true);
    }
    for (const output of ["Address 192.0.2.9 is already reserved", "OK\nvlan10 is in use", "Configuration not saved"]) {
      expect(isHarmlessReply(output), output).toBe(false);
    }
  });

  it("throws a structured error with the failed command and router output", () => {
    try {
      assertCliSuccess("hostname bad", "% Invalid input detected", { applied: ["ntp x"] });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(CliCommandError);
      const cliErr = err as CliCommandError;
      expect(cliErr.command).toBe("hostname bad");
      expect(cliErr.routerOutput).toBe("% Invalid input detected");
      expect(cliErr.errorLine).toBe("% Invalid input detected");
      expect(cliErr.appliedCommands).toEqual(["ntp x"]);
      expect(cliErr.message).toContain("startup-config was not overwritten");
      expect(cliErr.message).toContain("ntp x");
    }
  });
});

describe("write actions stop before write memory on CLI errors", () => {
  const cases: Array<{ params: ConfigureParams; failing: string }> = [
    { params: { action: "add_dhcp", mac: "aa:bb:cc:dd:ee:01", ip: "192.0.2.10" }, failing: "ip dhcp-reserve 192.0.2.10 aa:bb:cc:dd:ee:01" },
    { params: { action: "remove_dhcp", mac: "aa:bb:cc:dd:ee:01" }, failing: "no ip dhcp-reserve 192.0.2.10 aa:bb:cc:dd:ee:01" },
    { params: { action: "remove_syslog" }, failing: "no syslog server" },
    { params: { action: "set_hostname", hostname: "lab" }, failing: "hostname lab" },
    { params: { action: "set_auto_update", days: "sunday" }, failing: "auto-update days sunday" },
    { params: { action: "set_led", led_level: 10 }, failing: "led level 10" },
    { params: { action: "set_timezone", timezone: "UTC" }, failing: "timezone UTC" },
    { params: { action: "set_ntp", ntp_server: "pool.ntp.org" }, failing: "ntp pool.ntp.org" },
    { params: { action: "add_dns_redirect", domain: "ads.example.com", redirect_server: "0.0.0.0" }, failing: "ip dns redirect ads.example.com 0.0.0.0" },
    { params: { action: "remove_dns_redirect", domain: "ads.example.com" }, failing: "no ip dns redirect ads.example.com" },
    { params: { action: "delete_vlan", vlan_id: 10 }, failing: "no interface vlan10" },
  ];

  for (const { params, failing } of cases) {
    it(`${params.action}: throws and skips write memory`, async () => {
      failures.set(failing, "% Invalid input detected at '^' marker.");
      await expect(dispatchConfigure(DEV, params)).rejects.toBeInstanceOf(CliCommandError);
      expect(sentCommands()).toContain(failing);
      expect(sentCommands()).not.toContain("write memory");
      expect(mockCloseSession).toHaveBeenCalledWith(session);
    });
  }

  it("set_syslog: a mid-sequence failure reports what was applied and skips write memory", async () => {
    failures.set("syslog level 5", "% Invalid input detected");
    const err = (await dispatchConfigure(DEV, {
      action: "set_syslog",
      server_ip: "192.0.2.50",
      level: 5,
    }).catch((e: unknown) => e)) as CliCommandError;

    expect(err).toBeInstanceOf(CliCommandError);
    expect(err.command).toBe("syslog level 5");
    expect(err.appliedCommands).toEqual(["syslog server 192.0.2.50"]);
    expect(sentCommands()).not.toContain("syslog protocol udp");
    expect(sentCommands()).not.toContain("write memory");
  });

  it("a failed write memory is reported as not saved", async () => {
    failures.set("write memory", "Error: flash write failed");
    await expect(dispatchConfigure(DEV, { action: "set_hostname", hostname: "lab" })).rejects.toThrow(
      /startup-config was NOT saved/,
    );
  });

  it("update waits for the prompt (never a silent pause) with a long hard timeout", async () => {
    await dispatchConfigure(DEV, { action: "update" });
    const updateCall = mockRunCommand.mock.calls.find((call) => call[1] === "update");
    expect(updateCall?.[4]).toMatchObject({ requirePrompt: true, timeoutMs: 30 * 60_000 });
  });

  it("update / clear_update throw on router errors (no write memory involved)", async () => {
    failures.set("update", "Error: download failed");
    await expect(dispatchConfigure(DEV, { action: "update" })).rejects.toBeInstanceOf(CliCommandError);
    failures.set("clear update", "% Unknown command");
    await expect(dispatchConfigure(DEV, { action: "clear_update" })).rejects.toBeInstanceOf(CliCommandError);
    expect(sentCommands()).not.toContain("write memory");
  });
});

describe("create_vlan partial failure", () => {
  const VLAN: ConfigureParams = {
    action: "create_vlan",
    vlan_id: 20,
    parent: "en2",
    cidr: "192.0.2.1/24",
    dhcp_scope: "50-200",
  };

  it("leaves interface context with end, skips write memory, and explains the partial state", async () => {
    failures.set("ip address 192.0.2.1/24", "% Invalid input detected");
    const err = (await dispatchConfigure(DEV, VLAN).catch((e: unknown) => e)) as VlanPartialFailureError;

    expect(err).toBeInstanceOf(VlanPartialFailureError);
    expect(err.failedCommand).toBe("ip address 192.0.2.1/24");
    expect(err.appliedCommands).toEqual(["interface vlan20", "parent en2", "ip autoconfig lan"]);
    expect(err.leftInterfaceContext).toBe(true);
    expect(err.message).toContain("startup-config was not overwritten");
    expect(err.message).toContain("partial vlan20");

    expect(sentCommands()).toEqual([
      "interface vlan20",
      "parent en2",
      "ip autoconfig lan",
      "ip address 192.0.2.1/24",
      "end",
    ]);
    expect(session.broken).toBeFalsy();
  });

  it("marks the session broken when the cleanup end also fails", async () => {
    failures.set("parent en2", "% Unknown command");
    mockRunCommand.mockImplementation(async (_s: unknown, cmd: string) => {
      if (cmd === "end") throw new Error("SSH session closed");
      return failures.get(cmd) ?? "";
    });
    const err = (await dispatchConfigure(DEV, VLAN).catch((e: unknown) => e)) as VlanPartialFailureError;
    expect(err).toBeInstanceOf(VlanPartialFailureError);
    expect(err.leftInterfaceContext).toBe(false);
    expect(err.message).toContain("Could not confirm the session left interface context");
    expect(session.broken).toBe(true);
    expect(sentCommands()).not.toContain("write memory");
  });

  it("treats a cleanup end that the router rejects as not having left interface context", async () => {
    failures.set("parent en2", "% Unknown command");
    failures.set("end", "% Incomplete command");
    const err = (await dispatchConfigure(DEV, VLAN).catch((e: unknown) => e)) as VlanPartialFailureError;
    expect(err).toBeInstanceOf(VlanPartialFailureError);
    expect(err.leftInterfaceContext).toBe(false);
    expect(err.message).toContain("Could not confirm the session left interface context");
    expect(session.broken).toBe(true);
    expect(sentCommands()).toEqual(["interface vlan20", "parent en2", "end"]);
  });

  it("does not try to send end on a session that already closed", async () => {
    mockRunCommand.mockImplementation(async (s: ShellSession, cmd: string) => {
      if (cmd === "ip autoconfig lan") {
        s.closed = true;
        throw new Error("SSH session closed while waiting for output of 'ip autoconfig lan'");
      }
      return "";
    });
    await expect(dispatchConfigure(DEV, VLAN)).rejects.toThrow(/SSH session closed/);
    expect(sentCommands()).not.toContain("end");
    expect(sentCommands()).not.toContain("write memory");
  });

  it("fails before any interface change when the interface command itself is rejected", async () => {
    failures.set("interface vlan20", "% Invalid interface");
    const err = (await dispatchConfigure(DEV, VLAN).catch((e: unknown) => e)) as VlanPartialFailureError;
    expect(err.appliedCommands).toEqual([]);
    expect(err.message).not.toContain("partial");
    expect(sentCommands()).toEqual(["interface vlan20", "end"]);
  });

  it("still succeeds and saves when every step is accepted", async () => {
    failures.set(
      "show running-config",
      "interface vlan20\n parent en2\n ip address 192.0.2.1/24\n ip dhcp-scope 50-200\nend",
    );
    const result = await dispatchConfigure(DEV, VLAN);
    expect(result.applied).toBe(true);
    expect(sentCommands().slice(-4)).toEqual([
      "end",
      "write memory",
      "show running-config",
      "show interface summary",
    ]);
  });
});

describe("AXI error mapping", () => {
  it("maps router rejections to ROUTER_REJECTED", async () => {
    const { callCore } = await import("../src/cli/session.js");
    await expect(
      callCore(async () => {
        throw new CliCommandError("hostname x", "% Invalid input detected", "% Invalid input detected");
      }),
    ).rejects.toMatchObject({ code: "ROUTER_REJECTED" });
    await expect(
      callCore(async () => {
        throw new VlanPartialFailureError("vlan5", "parent en9", ["interface vlan5"], true, new CliCommandError("parent en9", "% x", "% x"));
      }),
    ).rejects.toMatchObject({ code: "ROUTER_REJECTED" });
  });

  it.each([
    ["write memory", "not saved"],
    ["update https://fw.example.com/a.bin", "show version"],
    ["clear update", "show version"],
  ])("does not advise a plain retry after a refused '%s'", async (cmd, advice) => {
    const { callCore } = await import("../src/cli/session.js");
    const err = await callCore(async () => {
      throw new CliCommandError(cmd, "% Failed", "% Failed");
    }).catch((e: unknown) => e as { suggestions: string[] });
    expect(err.suggestions.join(" ")).toContain(advice);
    expect(err.suggestions.join(" ")).not.toContain("check the values and retry");
  });

  it("says a write is unconfirmed when its reply is missing, even if the text looks like a validation error", async () => {
    const { callCore } = await import("../src/cli/session.js");
    const lost = new Error("SSH session closed; last line: reboot required");
    for (const thrown of [
      new UnknownOutcomeError("hostname x", `No reliable reply to 'hostname x': ${lost.message}.`, lost),
      new VlanPartialFailureError("vlan5", "parent en9", ["interface vlan5"], false, lost),
    ]) {
      const err = await callCore(async () => {
        throw thrown;
      }).catch((e: unknown) => e as { code: string; suggestions: string[] });
      expect(err.code).toBe("UNCONFIRMED");
      expect(err.suggestions.join(" ")).toContain("do not retry before you have checked");
    }
  });
});
