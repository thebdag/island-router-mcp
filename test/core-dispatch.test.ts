import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceConfig, ShellSession } from "../src/islandSsh.js";

const mockOpenSession = vi.fn();
const mockCloseSession = vi.fn();
const mockRunCommand = vi.fn();
const mockRunCommands = vi.fn();

vi.mock("../src/islandSsh.js", () => ({
  openSession: (...args: unknown[]) => mockOpenSession(...args),
  closeSession: (...args: unknown[]) => mockCloseSession(...args),
  runCommand: (...args: unknown[]) => mockRunCommand(...args),
  runCommands: (...args: unknown[]) => mockRunCommands(...args),
}));

import { dispatchConfigure } from "../src/core/configure.js";
import { dispatchQuery } from "../src/core/query.js";
import { withSession } from "../src/core/session.js";
import {
  requireParam,
  validateCidr,
  validateDescription,
  validateDhcpLease,
  validateDhcpScope,
  validateDomain,
  validateHostname,
  validateInterfaceName,
  validateIp,
  validateLedLevel,
  validateMac,
  validatePort,
  validateSingleToken,
  validateSyslogLevel,
  validateSyslogProtocol,
  validateVlanId,
} from "../src/core/validate.js";

const DEV: DeviceConfig = {
  id: "island-test",
  host: "192.0.2.1",
  port: 22,
  username: "admin",
  authMethod: "password",
};

const FAKE_SESSION = { fake: true } as unknown as ShellSession;

const SAMPLE_CONFIG = [
  "hostname Island-Test",
  "syslog server 192.0.2.50:514",
  "syslog level 5",
  "ntp pool.ntp.org",
  "ip dns redirect ads.example.com 0.0.0.0",
  "interface vlan10",
  "  parent en2",
  "  ip address 192.0.2.1/24",
  "  ip dhcp-server on",
  "  ip dhcp-scope 50-200",
  "  description \"IoT VLAN\"",
  "end",
].join("\n");

const SAMPLE_SUMMARY = [
  "Interface  Status  Protocol  Description",
  "en1        up      up        WAN",
  "en2        up      up        LAN",
  "vlan10     up      up        IoT VLAN",
].join("\n");

beforeEach(() => {
  vi.clearAllMocks();
  mockOpenSession.mockResolvedValue(FAKE_SESSION);
  mockRunCommands.mockResolvedValue({
    "show interface summary": SAMPLE_SUMMARY,
    "show ip interface": "en1 198.51.100.2/24",
    "show ip routes": "C 192.0.2.0/24 is directly connected, en2",
    "show ip neighbors": "IP 192.0.2.10 en2 MAC aa:bb:cc:dd:ee:01 REACHABLE ref 1 age 10 dev1",
    "show version": "Island Router firmware version 4.1.0\nHostname: Island-Test",
    "show stats": "cpu 5%",
    "show clock": "2026-12-04 12:00:00 UTC",
  });
  mockRunCommand.mockImplementation(async (_s: unknown, cmd: string) => {
    if (cmd === "show running-config") return SAMPLE_CONFIG;
    if (cmd === "show running-config differences") return "+ hostname Island-Test";
    if (cmd === "show interface summary") return SAMPLE_SUMMARY;
    if (cmd === "show interface") {
      return "en1 is up, line protocol is up\n  MTU 1500\n  100 bytes input, 200 bytes output";
    }
    if (cmd === "show ip neighbors") {
      return "IP 192.0.2.10 en2 MAC aa:bb:cc:dd:ee:01 REACHABLE ref 1 age 10 dev1";
    }
    if (cmd === "show ip routes") return "C 192.0.2.0/24 is directly connected, en2";
    if (cmd === "show log") return "Apr  1 14:23:01 Router info kernel: link up";
    if (cmd === "show syslog") return "Syslog server: 192.0.2.50\nPort: 514\nLevel: 5\nProtocol: udp";
    if (cmd === "show vpns") return "interface: wg0\nlistening port: 51820";
    if (cmd === "show ip dhcp-reservations csv") {
      return "MAC,IP,Hostname,Interface,Status\naa:bb:cc:dd:ee:01,192.0.2.10,dev1,en2,active";
    }
    if (cmd === "show stats json dhcpd") return "{}";
    if (cmd.startsWith("show history")) return "[]";
    if (cmd === "show speedtest") return "Download: 100 Mbps\nUpload: 50 Mbps\nLatency: 5 ms";
    if (cmd === "show ntp") return "ntp server pool.ntp.org";
    if (cmd === "show ntp status") return "Sync status: synchronized\nStratum: 2";
    if (cmd === "show ntp associations") {
      return "remote refid st t when poll reach delay offset jitter\n===\n*pool.ntp.org .GPS. 1 u 10 64 377 1.0 0.1 0.1";
    }
    if (cmd.startsWith("ping ")) {
      return "PING 192.0.2.1\n64 bytes from 192.0.2.1: ttl=64 time=1.0 ms\n3 packets transmitted, 3 packets received, 0% packet loss\nround-trip min/avg/max = 1.0/1.0/1.0 ms";
    }
    if (cmd === "show version") return "Island Router firmware version 4.1.0";
    if (cmd === "show version history") return "4.1.0 (current)";
    if (cmd === "show clock") return "2026-12-04 12:00:00 UTC";
    return "OK";
  });
});

describe("core/session", () => {
  it("always closes the session even when callback throws", async () => {
    await expect(
      withSession(DEV, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(mockOpenSession).toHaveBeenCalledWith(DEV, undefined);
    expect(mockCloseSession).toHaveBeenCalledWith(FAKE_SESSION);
  });
});

describe("core/query dispatchQuery", () => {
  it("dispatches all read-only actions cleanly", async () => {
    const status = (await dispatchQuery(DEV, { action: "status" })) as Record<string, unknown>;
    expect(status.device_id).toBe("island-test");
    expect(Array.isArray(status.interfaces)).toBe(true);

    const ifSummary = (await dispatchQuery(DEV, { action: "interfaces" })) as Record<string, unknown>;
    expect(ifSummary.command).toBe("show interface summary");

    const ifDetail = (await dispatchQuery(DEV, { action: "interfaces", detail: true })) as Record<string, unknown>;
    expect(ifDetail.command).toBe("show interface");

    expect(((await dispatchQuery(DEV, { action: "neighbors" })) as Record<string, unknown>).count).toBe(1);
    expect(((await dispatchQuery(DEV, { action: "routes" })) as Record<string, unknown>).count).toBe(1);
    expect(((await dispatchQuery(DEV, { action: "logs" })) as Record<string, unknown>).count).toBe(1);
    expect(((await dispatchQuery(DEV, { action: "config" })) as Record<string, unknown>).config).toContain("Island-Test");
    expect(((await dispatchQuery(DEV, { action: "config_diff" })) as Record<string, unknown>).output).toContain("Island-Test");
    expect(((await dispatchQuery(DEV, { action: "vpns" })) as Record<string, unknown>).device_id).toBe("island-test");
    expect(((await dispatchQuery(DEV, { action: "dhcp_reservations" })) as Record<string, unknown>).count).toBe(1);
    expect(((await dispatchQuery(DEV, { action: "speedtest" })) as Record<string, unknown>).count).toBe(1);
    expect(await dispatchQuery(DEV, { action: "history", time: "2h" })).toMatchObject({
      time_range: "2h",
      command: "show history begin 2h first %m format json",
    });
    expect(((await dispatchQuery(DEV, { action: "ntp" })) as Record<string, unknown>).device_id).toBe("island-test");
    expect(((await dispatchQuery(DEV, { action: "dns_redirects" })) as Record<string, unknown>).count).toBe(1);
    expect(((await dispatchQuery(DEV, { action: "vlans" })) as Record<string, unknown>).count).toBe(1);
    expect(((await dispatchQuery(DEV, { action: "subscribers", time: "1d", category: "unknown" })) as Record<string, unknown>).time_range).toBe("1d");
    expect(((await dispatchQuery(DEV, { action: "command", command: "show clock" })) as Record<string, unknown>).command).toBe("show clock");
    expect(((await dispatchQuery(DEV, { action: "ping", target: "192.0.2.1" })) as Record<string, unknown>).device_id).toBe("island-test");
    expect(((await dispatchQuery(DEV, { action: "audit", baseline: SAMPLE_CONFIG })) as Record<string, unknown>).device_id).toBe("island-test");
    expect(((await dispatchQuery(DEV, { action: "firmware_snapshot" })) as Record<string, unknown>).device_id).toBe("island-test");
  });

  it("rejects missing params, disallowed commands, flag targets, and unknown actions", async () => {
    await expect(dispatchQuery(DEV, { action: "command" })).rejects.toThrow("'command' parameter required");
    await expect(dispatchQuery(DEV, { action: "command", command: "reload" })).rejects.toThrow("Command not allowed");
    await expect(dispatchQuery(DEV, { action: "ping" })).rejects.toThrow("'target' parameter required");
    await expect(dispatchQuery(DEV, { action: "ping", target: "-f" })).rejects.toThrow("cannot start with '-'");
    await expect(dispatchQuery(DEV, { action: "bogus" as never })).rejects.toThrow("Unknown action");
  });
});

describe("core/configure dispatchConfigure", () => {
  it("executes every configure action at the global prompt with write memory (except update/clear_update)", async () => {
    /** Replies of the read-backs, changed as the test goes on. */
    const shown: Record<string, string> = {
      "show ip dhcp-reservations": "192.0.2.10 aa:bb:cc:dd:ee:01 printer",
      "show syslog": "",
      "show running-config": SAMPLE_CONFIG.replace("syslog level 5", "syslog level 7"),
    };
    const answer = mockRunCommand.getMockImplementation()!;
    mockRunCommand.mockImplementation(async (s: unknown, cmd: string) => {
      if (cmd === "no ip dhcp-reserve 192.0.2.10 aa:bb:cc:dd:ee:01") shown["show ip dhcp-reservations"] = "";
      return shown[cmd] ?? answer(s, cmd);
    });

    const addDhcp = await dispatchConfigure(DEV, {
      action: "add_dhcp",
      mac: "aa:bb:cc:dd:ee:01",
      ip: "192.0.2.10",
      hostname: "printer",
    });
    expect(addDhcp.applied).toBe(true);
    expect(mockRunCommand).toHaveBeenCalledWith(FAKE_SESSION, "ip dhcp-reserve 192.0.2.10 aa:bb:cc:dd:ee:01 printer", 2000);
    expect(mockRunCommand).toHaveBeenCalledWith(FAKE_SESSION, "write memory", 3000);

    const remDhcp = await dispatchConfigure(DEV, { action: "remove_dhcp", mac: "aa:bb:cc:dd:ee:01" });
    expect(remDhcp.removed).toBe(true);

    const setSyslogDefault = await dispatchConfigure(DEV, {
      action: "set_syslog",
      server_ip: "192.0.2.50",
    });
    expect(setSyslogDefault.configured).toBe(true);
    expect(mockRunCommand).toHaveBeenCalledWith(FAKE_SESSION, "syslog server 192.0.2.50", 2000);

    shown["show running-config"] = SAMPLE_CONFIG.replace(":514", ":1514\nsyslog protocol tcp");
    const setSyslogCustom = await dispatchConfigure(DEV, {
      action: "set_syslog",
      server_ip: "192.0.2.50",
      port: 1514,
      level: 5,
      protocol: "tcp",
    });
    expect(setSyslogCustom.level_name).toBe("informational");
    expect(mockRunCommand).toHaveBeenCalledWith(FAKE_SESSION, "syslog server 192.0.2.50:1514", 2000);

    expect(setSyslogCustom).toMatchObject({ configured: true, verified: true });

    shown["show running-config"] = SAMPLE_CONFIG.replace(/^syslog.*\n/gm, "");
    expect((await dispatchConfigure(DEV, { action: "remove_syslog" })).removed).toBe(true);
    delete shown["show running-config"];
    expect((await dispatchConfigure(DEV, { action: "set_hostname", hostname: "Island-Test" })).configured).toBe(true);
    expect((await dispatchConfigure(DEV, { action: "set_auto_update", days: "sunday", time_str: "03:00" })).configured).toBe(true);
    // The version does not change here, so nothing shows that the update installed anything.
    expect((await dispatchConfigure(DEV, { action: "update" })).updated).toBeNull();
    expect((await dispatchConfigure(DEV, { action: "update", url: "https://example.com/fw.bin" })).url).toBe("https://example.com/fw.bin");
    expect((await dispatchConfigure(DEV, { action: "clear_update" })).cleared).toBe(true);
    expect((await dispatchConfigure(DEV, { action: "set_led", led_level: 50 })).led_level).toBe(50);
    expect((await dispatchConfigure(DEV, { action: "set_timezone", timezone: "UTC" })).configured).toBe(true);
    expect((await dispatchConfigure(DEV, { action: "set_ntp", ntp_server: "pool.ntp.org" })).configured).toBe(true);
    expect((await dispatchConfigure(DEV, { action: "add_dns_redirect", domain: "ads.example.com", redirect_server: "0.0.0.0" })).applied).toBe(true);
    expect((await dispatchConfigure(DEV, { action: "remove_dns_redirect", domain: "gone.example.com" })).removed).toBe(true);

    const createVlan = await dispatchConfigure(DEV, {
      action: "create_vlan",
      vlan_id: 10,
      parent: "en2",
      cidr: "192.0.2.1/24",
      description: "IoT VLAN",
      dhcp_server: true,
      dhcp_scope: "50-200",
    });
    expect(createVlan).toMatchObject({ applied: true, vlan: { vlanId: 10 } });
    expect(mockRunCommand).toHaveBeenCalledWith(FAKE_SESSION, "interface vlan10", 2000);
    expect(mockRunCommand).toHaveBeenCalledWith(FAKE_SESSION, "end", 2000);

    shown["show running-config"] = "hostname Island-Test";
    const deleteVlan = await dispatchConfigure(DEV, { action: "delete_vlan", vlan_id: 10 });
    expect(deleteVlan.deleted).toBe(true);
    expect(mockRunCommand).toHaveBeenCalledWith(FAKE_SESSION, "no interface vlan10", 2000);
  });

  it("enforces required params and input validation errors", async () => {
    await expect(dispatchConfigure(DEV, { action: "unknown_op" })).rejects.toThrow("Unknown configure action");
    await expect(dispatchConfigure(DEV, { action: "set_led" })).rejects.toThrow("'led_level' required");
    await expect(dispatchConfigure(DEV, { action: "add_dns_redirect" })).rejects.toThrow("'domain' required");
    await expect(dispatchConfigure(DEV, { action: "add_dns_redirect", domain: "a.com" })).rejects.toThrow("'redirect_server' required");
    await expect(dispatchConfigure(DEV, { action: "create_vlan" })).rejects.toThrow("'vlan_id' required");
    await expect(dispatchConfigure(DEV, { action: "delete_vlan" })).rejects.toThrow("'vlan_id' required");
    await expect(dispatchConfigure(DEV, { action: "set_auto_update", days: "   " })).rejects.toThrow("cannot be empty");
    await expect(dispatchConfigure(DEV, { action: "update", url: "bad url with spaces" })).rejects.toThrow("Invalid update url");
  });
});

describe("core/validate edge cases", () => {
  it("validates and rejects boundary values", () => {
    expect(() => validateMac("bad")).toThrow("Invalid MAC");
    expect(() => validateIp("256.0.0.1")).toThrow("octets must be 0–255");
    expect(() => validateIp("not-an-ip")).toThrow("Invalid IP");
    expect(() => validateSingleToken("two words", "field")).toThrow("single non-empty token");
    expect(() => validateHostname("-bad")).toThrow("Invalid hostname");
    expect(() => validatePort(0)).toThrow("Invalid port");
    expect(() => validateSyslogLevel(8)).toThrow("Invalid syslog level");
    expect(() => validateSyslogProtocol("sctp")).toThrow("Invalid syslog protocol");
    expect(() => validateLedLevel(101)).toThrow("Invalid led_level");
    expect(() => validateDhcpLease(0)).toThrow("Invalid dhcp_lease");
    expect(() => validateDescription('bad"quote')).toThrow("cannot contain double quotes");
    expect(() => validateDescription("a".repeat(129))).toThrow("exceeds maximum length");
    expect(() => validateDomain("bad domain!")).toThrow("Invalid domain");
    expect(() => requireParam(undefined, "mac")).toThrow("'mac' required");
    expect(() => validateVlanId(4095)).toThrow("Invalid vlan_id");
    expect(() => validateInterfaceName("9bad")).toThrow("Invalid interface name");
    expect(() => validateCidr("192.0.2.1")).toThrow("Invalid CIDR");
    expect(() => validateCidr("192.0.2.1/32")).toThrow("Invalid CIDR prefix length");
    expect(() => validateDhcpScope("abc")).toThrow("Invalid dhcp_scope");
  });
});
