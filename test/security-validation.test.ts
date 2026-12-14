import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceConfig } from "../src/islandSsh.js";

const withSessionMock = vi.fn();

vi.mock("../src/core/session.js", () => ({
  withSession: (...args: unknown[]) => withSessionMock(...args),
  withReadSession: (...args: unknown[]) => withSessionMock(...args),
}));

import { isCommandAllowed, normalizeShowCommand } from "../src/allowedCommands.js";
import {
  validateDescription,
  validateDhcpLease,
  validateHostname,
  validateLedLevel,
  validatePort,
  validateSafe,
  validateSingleToken,
  validateSyslogLevel,
  validateSyslogProtocol,
} from "../src/core/validate.js";
import {
  configAddDhcp,
  configAutoUpdate,
  configCreateVlan,
  configHostname,
  configLed,
  configNtp,
  configSyslog,
  configTimezone,
} from "../src/core/configure.js";
import {
  queryCommand,
  queryHistory,
  queryPing,
  querySubscribers,
} from "../src/core/query.js";

const DUMMY_DEVICE: DeviceConfig = {
  id: "test-router",
  host: "192.0.2.1",
  port: 22,
  username: "admin",
  authMethod: "password",
};

beforeEach(() => {
  withSessionMock.mockReset();
  withSessionMock.mockImplementation(() => {
    throw new Error("SSH session must not be opened for invalid input");
  });
});

describe("isCommandAllowed and normalizeShowCommand", () => {
  it("allows legitimate show commands", () => {
    expect(isCommandAllowed("show version")).toBe(true);
    expect(isCommandAllowed("version")).toBe(true);
    expect(isCommandAllowed("  show version  ")).toBe(true);
    expect(isCommandAllowed("show ip routes")).toBe(true);
    expect(isCommandAllowed("show history begin 1h")).toBe(true);
    expect(isCommandAllowed("show interface en1")).toBe(true);
    expect(isCommandAllowed("show running-config differences")).toBe(true);
    expect(normalizeShowCommand("  version  ")).toBe("show version");
  });

  it("blocks ASCII control characters including CR, LF, NUL, TAB, ESC, DEL", () => {
    const controlPayloads = [
      "show version \n reboot",
      "show version\rreboot",
      "show version\r\nreboot",
      "show version\0",
      "show version\n",
      "\nshow version",
      "show version\treboot",
      "show version\x1b[31m",
      "show version\x7f",
    ];
    for (const payload of controlPayloads) {
      expect(isCommandAllowed(payload), `expected blocked: ${JSON.stringify(payload)}`).toBe(false);
      expect(
        isCommandAllowed(normalizeShowCommand(payload)),
        `expected blocked after normalize: ${JSON.stringify(payload)}`,
      ).toBe(false);
    }
  });

  it("blocks shell chaining metacharacters", () => {
    const shellPayloads = [
      "show version; reboot",
      "show version && reboot",
      "show version | cat",
      "show version `reboot`",
      "show version $(reboot)",
      "show version {reboot}",
    ];
    for (const payload of shellPayloads) {
      expect(isCommandAllowed(payload), `expected blocked: ${JSON.stringify(payload)}`).toBe(false);
    }
  });

  it("rejects non-allowlisted and empty commands", () => {
    expect(isCommandAllowed("reboot")).toBe(false);
    expect(isCommandAllowed("reload")).toBe(false);
    expect(isCommandAllowed("write memory")).toBe(false);
    expect(isCommandAllowed("")).toBe(false);
    expect(isCommandAllowed("   ")).toBe(false);
  });
});

describe("shared validators", () => {
  it("validateSafe rejects control characters and shell metacharacters", () => {
    expect(() => validateSafe("normal-value_1.0", "field")).not.toThrow();
    expect(() => validateSafe("sunday wednesday", "days")).not.toThrow();

    for (const bad of ["a\nb", "a\rb", "a\0b", "a\tb", "a\x1bb", "a\x7fb"]) {
      expect(() => validateSafe(bad, "field")).toThrow(/control characters/);
    }
    for (const bad of ["a;b", "a&b", "a|b", "a`b", "a$b", "a(b)", "a{b}"]) {
      expect(() => validateSafe(bad, "field")).toThrow(/metacharacters/);
    }
  });

  it("validateSingleToken rejects whitespace, empty, control chars, and shell metachars", () => {
    expect(() => validateSingleToken("1h", "time")).not.toThrow();
    expect(() => validateSingleToken("3:00", "time")).not.toThrow();
    expect(() => validateSingleToken("US/Pacific", "timezone")).not.toThrow();
    expect(() => validateSingleToken("", "time")).toThrow();
    expect(() => validateSingleToken("1h extra", "time")).toThrow(/single non-empty token/);
    expect(() => validateSingleToken("1h\nreboot", "time")).toThrow(/control characters/);
    expect(() => validateSingleToken("1h;reboot", "time")).toThrow(/metacharacters/);
  });

  it("validateHostname enforces RFC-style hostname labels", () => {
    expect(() => validateHostname("nas")).not.toThrow();
    expect(() => validateHostname("island-edge-1")).not.toThrow();
    expect(() => validateHostname("router.local")).not.toThrow();
    expect(() => validateHostname("a".repeat(63))).not.toThrow();

    expect(() => validateHostname("")).toThrow();
    expect(() => validateHostname("a".repeat(64))).toThrow();
    expect(() => validateHostname("-leading-dash")).toThrow();
    expect(() => validateHostname(".leading-dot")).toThrow();
    expect(() => validateHostname("bad host")).toThrow();
    expect(() => validateHostname("host\nreboot")).toThrow();
    expect(() => validateHostname("host;reboot")).toThrow();
  });

  it("validatePort enforces integer range 1–65535", () => {
    expect(() => validatePort(1)).not.toThrow();
    expect(() => validatePort(514)).not.toThrow();
    expect(() => validatePort(65535)).not.toThrow();

    for (const bad of [0, -1, 65536, 514.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => validatePort(bad)).toThrow(/Invalid port/);
    }
  });

  it("validateSyslogLevel enforces integer range 0–7", () => {
    for (let i = 0; i <= 7; i++) {
      expect(() => validateSyslogLevel(i)).not.toThrow();
    }
    for (const bad of [-1, 8, 3.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => validateSyslogLevel(bad)).toThrow(/Invalid syslog level/);
    }
  });

  it("validateSyslogProtocol enforces strictly udp or tcp", () => {
    expect(validateSyslogProtocol("udp")).toBe("udp");
    expect(validateSyslogProtocol("tcp")).toBe("tcp");
    expect(validateSyslogProtocol("UDP")).toBe("udp");
    expect(validateSyslogProtocol("TCP")).toBe("tcp");

    for (const bad of ["icmp", "", "udp ", " udp", "udp\n", "udp; reboot"]) {
      expect(() => validateSyslogProtocol(bad)).toThrow();
    }
  });

  it("validateLedLevel enforces integer range 0–100", () => {
    expect(() => validateLedLevel(0)).not.toThrow();
    expect(() => validateLedLevel(50)).not.toThrow();
    expect(() => validateLedLevel(100)).not.toThrow();

    for (const bad of [-1, 101, 50.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => validateLedLevel(bad)).toThrow(/Invalid led_level/);
    }
  });

  it("validateDhcpLease enforces positive integer seconds", () => {
    expect(() => validateDhcpLease(1)).not.toThrow();
    expect(() => validateDhcpLease(60)).not.toThrow();
    expect(() => validateDhcpLease(1800)).not.toThrow();
    expect(() => validateDhcpLease(86400)).not.toThrow();

    for (const bad of [0, -60, 1800.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => validateDhcpLease(bad)).toThrow(/Invalid dhcp_lease/);
    }
  });

  it("validateDescription rejects quotes, backslashes, control chars, shell metachars, and overlong strings", () => {
    expect(() => validateDescription("IoT VLAN")).not.toThrow();
    expect(() => validateDescription("Guest Network - Floor 2")).not.toThrow();
    expect(() => validateDescription("a".repeat(128))).not.toThrow();

    expect(() => validateDescription('IoT"\nend\nreboot')).toThrow();
    expect(() => validateDescription('IoT "quoted"')).toThrow(/double quotes or backslashes/);
    expect(() => validateDescription("IoT\\VLAN")).toThrow(/double quotes or backslashes/);
    expect(() => validateDescription("IoT\nVLAN")).toThrow(/control characters/);
    expect(() => validateDescription("IoT\0VLAN")).toThrow(/control characters/);
    expect(() => validateDescription("IoT; reboot")).toThrow(/metacharacters/);
    expect(() => validateDescription("a".repeat(129))).toThrow(/maximum length/);
  });
});

describe("core actions reject invalid/injection payloads BEFORE opening SSH", () => {
  it("configAddDhcp blocks hostname injection before SSH", async () => {
    await expect(
      configAddDhcp(DUMMY_DEVICE, "aa:bb:cc:dd:ee:ff", "192.0.2.50", "nas\nreboot"),
    ).rejects.toThrow();
    await expect(
      configAddDhcp(DUMMY_DEVICE, "aa:bb:cc:dd:ee:ff", "192.0.2.50", "nas; reboot"),
    ).rejects.toThrow();
    await expect(
      configAddDhcp(DUMMY_DEVICE, "aa:bb:cc:dd:ee:ff", "192.0.2.50", "nas extra"),
    ).rejects.toThrow();
    expect(withSessionMock).not.toHaveBeenCalled();
  });

  it("configSyslog blocks NaN/out-of-range port & level and invalid protocol before SSH", async () => {
    await expect(
      configSyslog(DUMMY_DEVICE, "192.0.2.10", Number.NaN, 5, "udp"),
    ).rejects.toThrow(/Invalid port/);
    await expect(
      configSyslog(DUMMY_DEVICE, "192.0.2.10", 0, 5, "udp"),
    ).rejects.toThrow(/Invalid port/);
    await expect(
      configSyslog(DUMMY_DEVICE, "192.0.2.10", 70000, 5, "udp"),
    ).rejects.toThrow(/Invalid port/);
    await expect(
      configSyslog(DUMMY_DEVICE, "192.0.2.10", 514, Number.NaN, "udp"),
    ).rejects.toThrow(/Invalid syslog level/);
    await expect(
      configSyslog(DUMMY_DEVICE, "192.0.2.10", 514, 8, "udp"),
    ).rejects.toThrow(/Invalid syslog level/);
    await expect(
      configSyslog(DUMMY_DEVICE, "192.0.2.10", 514, -1, "udp"),
    ).rejects.toThrow(/Invalid syslog level/);
    await expect(
      configSyslog(DUMMY_DEVICE, "192.0.2.10", 514, 5, "icmp"),
    ).rejects.toThrow(/Invalid syslog protocol/);
    await expect(
      configSyslog(DUMMY_DEVICE, "192.0.2.10", 514, 5, "udp\nreboot"),
    ).rejects.toThrow();
    expect(withSessionMock).not.toHaveBeenCalled();
  });

  it("configHostname blocks injection and invalid hostnames before SSH", async () => {
    await expect(configHostname(DUMMY_DEVICE, "edge\nreboot")).rejects.toThrow();
    await expect(configHostname(DUMMY_DEVICE, "edge\rreboot")).rejects.toThrow();
    await expect(configHostname(DUMMY_DEVICE, "edge; reboot")).rejects.toThrow();
    await expect(configHostname(DUMMY_DEVICE, "edge extra")).rejects.toThrow();
    expect(withSessionMock).not.toHaveBeenCalled();
  });

  it("configLed blocks out-of-range and NaN levels before SSH", async () => {
    await expect(configLed(DUMMY_DEVICE, -1)).rejects.toThrow(/Invalid led_level/);
    await expect(configLed(DUMMY_DEVICE, 101)).rejects.toThrow(/Invalid led_level/);
    await expect(configLed(DUMMY_DEVICE, Number.NaN)).rejects.toThrow(/Invalid led_level/);
    await expect(configLed(DUMMY_DEVICE, 50.5)).rejects.toThrow(/Invalid led_level/);
    expect(withSessionMock).not.toHaveBeenCalled();
  });

  it("configCreateVlan blocks description quote/newline injection and invalid dhcpLease before SSH", async () => {
    await expect(
      configCreateVlan(DUMMY_DEVICE, {
        vlanId: 20,
        parent: "en1",
        cidr: "192.0.2.1/24",
        description: 'IoT"\nend\nreboot',
      }),
    ).rejects.toThrow();
    await expect(
      configCreateVlan(DUMMY_DEVICE, {
        vlanId: 20,
        parent: "en1",
        cidr: "192.0.2.1/24",
        description: 'IoT "escape"',
      }),
    ).rejects.toThrow(/double quotes/);
    await expect(
      configCreateVlan(DUMMY_DEVICE, {
        vlanId: 20,
        parent: "en1",
        cidr: "192.0.2.1/24",
        dhcpLease: 0,
      }),
    ).rejects.toThrow(/Invalid dhcp_lease/);
    await expect(
      configCreateVlan(DUMMY_DEVICE, {
        vlanId: 20,
        parent: "en1",
        cidr: "192.0.2.1/24",
        dhcpLease: Number.NaN,
      }),
    ).rejects.toThrow(/Invalid dhcp_lease/);
    expect(withSessionMock).not.toHaveBeenCalled();
  });

  it("configAutoUpdate validates both days and time BEFORE opening SSH", async () => {
    await expect(configAutoUpdate(DUMMY_DEVICE, "all\nreboot", "3:00")).rejects.toThrow();
    await expect(configAutoUpdate(DUMMY_DEVICE, "all", "3:00\nreboot")).rejects.toThrow();
    await expect(configAutoUpdate(DUMMY_DEVICE, "all", "3:00\rreboot")).rejects.toThrow();
    await expect(configAutoUpdate(DUMMY_DEVICE, "all", "3:00; reboot")).rejects.toThrow();
    await expect(configAutoUpdate(DUMMY_DEVICE, "all", "3:00 extra")).rejects.toThrow();
    await expect(configAutoUpdate(DUMMY_DEVICE, "   ", "3:00")).rejects.toThrow();
    expect(withSessionMock).not.toHaveBeenCalled();
  });

  it("configTimezone and configNtp reject control chars and whitespace before SSH", async () => {
    await expect(configTimezone(DUMMY_DEVICE, "UTC\nreboot")).rejects.toThrow();
    await expect(configTimezone(DUMMY_DEVICE, "US/Pacific extra")).rejects.toThrow();
    await expect(configNtp(DUMMY_DEVICE, "time.cloudflare.com\nreboot")).rejects.toThrow();
    await expect(configNtp(DUMMY_DEVICE, "time.cloudflare.com extra")).rejects.toThrow();
    expect(withSessionMock).not.toHaveBeenCalled();
  });

  it("queryPing blocks control chars, shell metachars, whitespace, and flag injection before SSH", async () => {
    await expect(queryPing(DUMMY_DEVICE, "1.1.1.1\nreboot")).rejects.toThrow();
    await expect(queryPing(DUMMY_DEVICE, "1.1.1.1\rreboot")).rejects.toThrow();
    await expect(queryPing(DUMMY_DEVICE, "1.1.1.1; reboot")).rejects.toThrow();
    await expect(queryPing(DUMMY_DEVICE, "1.1.1.1 extra")).rejects.toThrow();
    await expect(queryPing(DUMMY_DEVICE, "-f")).rejects.toThrow();
    expect(withSessionMock).not.toHaveBeenCalled();
  });

  it("queryHistory and querySubscribers block control chars and whitespace in time before SSH", async () => {
    await expect(queryHistory(DUMMY_DEVICE, "1h\nreboot")).rejects.toThrow();
    await expect(queryHistory(DUMMY_DEVICE, "1h; reboot")).rejects.toThrow();
    await expect(queryHistory(DUMMY_DEVICE, "1h where all")).rejects.toThrow();
    await expect(queryHistory(DUMMY_DEVICE, "1h\0")).rejects.toThrow();
    await expect(querySubscribers(DUMMY_DEVICE, "1d\nreboot")).rejects.toThrow();
    await expect(querySubscribers(DUMMY_DEVICE, "1d extra")).rejects.toThrow();
    await expect(querySubscribers(DUMMY_DEVICE, "1d", "iot\n")).rejects.toThrow();
    expect(withSessionMock).not.toHaveBeenCalled();
  });

  it("queryCommand blocks control chars, shell metachars, and non-show commands before SSH", async () => {
    await expect(queryCommand(DUMMY_DEVICE, "show version\nreboot")).rejects.toThrow();
    await expect(queryCommand(DUMMY_DEVICE, "show version\rreboot")).rejects.toThrow();
    await expect(queryCommand(DUMMY_DEVICE, "show version\n")).rejects.toThrow();
    await expect(queryCommand(DUMMY_DEVICE, "show version\0")).rejects.toThrow();
    await expect(queryCommand(DUMMY_DEVICE, "show version; reboot")).rejects.toThrow();
    await expect(queryCommand(DUMMY_DEVICE, "reboot")).rejects.toThrow();
    expect(withSessionMock).not.toHaveBeenCalled();
  });
});
