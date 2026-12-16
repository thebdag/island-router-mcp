import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AxiError } from "axi-sdk-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceConfig } from "../src/islandSsh.js";

const mockCoreQuery = {
  queryStatus: vi.fn(),
  queryInterfaces: vi.fn(),
  queryNeighbors: vi.fn(),
  queryRoutes: vi.fn(),
  queryLogs: vi.fn(),
  queryConfig: vi.fn(),
  queryConfigDiff: vi.fn(),
  queryVpns: vi.fn(),
  queryDhcpReservations: vi.fn(),
  queryNtp: vi.fn(),
  queryDnsRedirects: vi.fn(),
  queryCommand: vi.fn(),
  queryPing: vi.fn(),
  queryVlans: vi.fn(),
  querySubscribers: vi.fn(),
  queryAudit: vi.fn(),
  queryFirmwareSnapshot: vi.fn(),
};

const mockDispatchConfigure = vi.fn();
const mockCoreWithSession = vi.fn();

vi.mock("../src/core/query.js", () => ({
  queryStatus: (...args: unknown[]) => mockCoreQuery.queryStatus(...args),
  queryInterfaces: (...args: unknown[]) => mockCoreQuery.queryInterfaces(...args),
  queryNeighbors: (...args: unknown[]) => mockCoreQuery.queryNeighbors(...args),
  queryRoutes: (...args: unknown[]) => mockCoreQuery.queryRoutes(...args),
  queryLogs: (...args: unknown[]) => mockCoreQuery.queryLogs(...args),
  queryConfig: (...args: unknown[]) => mockCoreQuery.queryConfig(...args),
  queryConfigDiff: (...args: unknown[]) => mockCoreQuery.queryConfigDiff(...args),
  queryVpns: (...args: unknown[]) => mockCoreQuery.queryVpns(...args),
  queryDhcpReservations: (...args: unknown[]) => mockCoreQuery.queryDhcpReservations(...args),
  queryNtp: (...args: unknown[]) => mockCoreQuery.queryNtp(...args),
  queryDnsRedirects: (...args: unknown[]) => mockCoreQuery.queryDnsRedirects(...args),
  queryCommand: (...args: unknown[]) => mockCoreQuery.queryCommand(...args),
  queryPing: (...args: unknown[]) => mockCoreQuery.queryPing(...args),
  queryVlans: (...args: unknown[]) => mockCoreQuery.queryVlans(...args),
  querySubscribers: (...args: unknown[]) => mockCoreQuery.querySubscribers(...args),
  queryAudit: (...args: unknown[]) => mockCoreQuery.queryAudit(...args),
  queryFirmwareSnapshot: (...args: unknown[]) => mockCoreQuery.queryFirmwareSnapshot(...args),
}));

vi.mock("../src/core/configure.js", () => ({
  dispatchConfigure: (...args: unknown[]) => mockDispatchConfigure(...args),
}));

vi.mock("../src/core/session.js", () => ({
  withSession: (...args: unknown[]) => mockCoreWithSession(...args),
  withReadSession: (...args: unknown[]) => mockCoreWithSession(...args),
}));

import { auditCommand, firmwareSnapshotCommand } from "../src/cli/commands/audit.js";
import { configCommand, configDiffCommand } from "../src/cli/commands/config.js";
import { configureCommand } from "../src/cli/commands/configure.js";
import { devicesCommand } from "../src/cli/commands/devices.js";
import { dhcpCommand } from "../src/cli/commands/dhcp.js";
import { dnsRedirectsCommand } from "../src/cli/commands/dnsRedirects.js";
import { interfacesCommand } from "../src/cli/commands/interfaces.js";
import { logsCommand } from "../src/cli/commands/logs.js";
import { neighborsCommand } from "../src/cli/commands/neighbors.js";
import { ntpCommand } from "../src/cli/commands/ntp.js";
import { pingCommand } from "../src/cli/commands/ping.js";
import { routesCommand } from "../src/cli/commands/routes.js";
import { showCommand } from "../src/cli/commands/show.js";
import { statusCommand } from "../src/cli/commands/status.js";
import { subscribersCommand } from "../src/cli/commands/subscribers.js";
import { vlansCommand } from "../src/cli/commands/vlans.js";
import { vpnsCommand } from "../src/cli/commands/vpns.js";
import { COMMAND_HELP, TOP_LEVEL_HELP } from "../src/cli/help.js";
import { callCore, createContext, deviceFromContext, withSession, type CliContext } from "../src/cli/session.js";

const DEV: DeviceConfig = {
  id: "edge-1",
  host: "192.0.2.1",
  port: 22,
  username: "admin",
  authMethod: "password",
  description: "Primary",
};

const CTX: CliContext = { devices: [DEV] };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("cli/session helpers", () => {
  it("creates context, resolves devices, and maps errors to AxiError", async () => {
    expect(createContext().devices.length).toBeGreaterThanOrEqual(1);
    expect(deviceFromContext(CTX, "edge-1")).toEqual(DEV);
    expect(() => deviceFromContext(CTX, "missing")).toThrow(AxiError);

    mockCoreWithSession.mockRejectedValueOnce(new Error("SSH timed out"));
    await expect(withSession(DEV, async () => "ok")).rejects.toMatchObject({ code: "CONNECTION_ERROR" });

    mockCoreWithSession.mockRejectedValueOnce(new Error("unexpected failure"));
    await expect(withSession(DEV, async () => "ok")).rejects.toMatchObject({ code: "ERROR" });

    mockCoreWithSession.mockRejectedValueOnce(new AxiError("already", "CUSTOM"));
    await expect(withSession(DEV, async () => "ok")).rejects.toMatchObject({ code: "CUSTOM" });

    await expect(callCore(async () => { throw new Error("Invalid MAC"); })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(callCore(async () => { throw new Error("ECONNREFUSED"); })).rejects.toMatchObject({ code: "CONNECTION_ERROR" });
    await expect(callCore(async () => { throw new Error("other"); })).rejects.toMatchObject({ code: "ERROR" });
  });
});

describe("cli read commands", () => {
  it("handles devices, help, status, interfaces, neighbors, routes", async () => {
    expect(TOP_LEVEL_HELP).toContain("island-axi");
    expect(COMMAND_HELP["status"]).toBeDefined();
    expect(devicesCommand([], CTX)).toHaveProperty("devices");

    mockCoreQuery.queryStatus.mockResolvedValue({
      interfaces: [{ status: "up" }, { status: "down" }],
      version: { firmware: "4.1.0", hostname: "Island-1", uptime: "1d" },
      routes: [{}],
      neighbors: [{}, {}],
    });
    const st = await statusCommand(["--device", "edge-1"], CTX);
    expect(st.interfaces).toBe("1 up, 1 down (2 total)");

    mockCoreQuery.queryInterfaces.mockResolvedValueOnce({ interfaces: [] });
    expect((await interfacesCommand([], CTX)).interfaces).toBe("0 interfaces found");

    mockCoreQuery.queryInterfaces.mockResolvedValueOnce({
      interfaces: [
        { name: "en1", status: "up", protocol: "up", description: "WAN", txBytes: 10, rxBytes: 20 },
        { name: "en2", status: "up", protocol: "up", description: "LAN", txBytes: 30, rxBytes: 40 },
      ],
    });
    const ifRes = await interfacesCommand(["--detail", "--limit", "1"], CTX);
    expect(ifRes.count).toBe("1 of 2 total");

    mockCoreQuery.queryNeighbors.mockResolvedValueOnce({ neighbors: [] });
    expect((await neighborsCommand([], CTX)).neighbors).toBe("0 neighbors found");

    mockCoreQuery.queryNeighbors.mockResolvedValueOnce({
      neighbors: [
        { ip: "192.0.2.10", mac: "aa:bb:cc:dd:ee:01", interface: "en2", state: "REACHABLE" },
        { ip: "192.0.2.11", mac: "aa:bb:cc:dd:ee:02", interface: "en2", state: "STALE" },
      ],
    });
    expect((await neighborsCommand(["--limit", "1"], CTX)).count).toBe("1 of 2 total");

    mockCoreQuery.queryRoutes.mockResolvedValueOnce({ routes: [] });
    expect((await routesCommand([], CTX)).routes).toBe("0 routes found");

    mockCoreQuery.queryRoutes.mockResolvedValueOnce({
      routes: [
        { destination: "0.0.0.0", gateway: "198.51.100.1", interface: "en1", type: "S" },
        { destination: "192.0.2.0", gateway: "directly connected", interface: "en2", type: "C" },
      ],
    });
    expect((await routesCommand(["--limit", "1"], CTX)).count).toBe("1 of 2 total");
  });

  it("handles logs, config, config-diff, vpns, dhcp, ntp, dns-redirects", async () => {
    mockCoreQuery.queryLogs.mockResolvedValueOnce({ entries: [], syslog_config: { enabled: false } });
    expect((await logsCommand([], CTX)).logs).toBe("0 log entries found");

    mockCoreQuery.queryLogs.mockResolvedValueOnce({
      entries: [
        { timestamp: "Apr 1", severity: "info", message: "m1" },
        { timestamp: "Apr 2", severity: "warn", message: "x".repeat(200) },
      ],
      syslog_config: { enabled: true },
    });
    expect((await logsCommand(["--limit", "1"], CTX)).count).toBe("1 of 2 total");

    mockCoreQuery.queryConfig.mockResolvedValue({ config: "a".repeat(2000) });
    expect((await configCommand([], CTX)).help).toEqual([
      "Run `island-axi config --full` to see complete running-config",
    ]);
    expect((await configCommand(["--full"], CTX)).config).toHaveLength(2000);

    mockCoreQuery.queryConfigDiff.mockResolvedValueOnce({ output: "   " });
    expect((await configDiffCommand([], CTX)).diff).toContain("0 differences");

    mockCoreQuery.queryConfigDiff.mockResolvedValueOnce({ output: "b".repeat(2000) });
    expect((await configDiffCommand([], CTX)).help).toEqual([
      "Run `island-axi config-diff --full` for complete diff",
    ]);

    mockCoreQuery.queryVpns.mockResolvedValueOnce({ vpn: { peers: [] } });
    expect((await vpnsCommand([], CTX)).vpns).toBe("0 VPN peers found");

    mockCoreQuery.queryVpns.mockResolvedValueOnce({
      vpn: {
        interfaceName: "wg0",
        peers: [{ id: "p1", name: "hq", status: "active", endpoint: "198.51.100.1:51820", latestHandshake: "1m" }],
      },
    });
    expect((await vpnsCommand([], CTX)).peers_online).toBe(1);

    mockCoreQuery.queryDhcpReservations.mockResolvedValueOnce({ reservations: [] });
    expect((await dhcpCommand([], CTX)).dhcp).toBe("0 DHCP reservations found");

    mockCoreQuery.queryDhcpReservations.mockResolvedValueOnce({
      reservations: [{ mac: "aa:bb:cc:dd:ee:01", ip: "192.0.2.10", hostname: "tv", status: "active" }],
    });
    expect((await dhcpCommand([], CTX)).count).toBe(1);

    mockCoreQuery.queryNtp.mockResolvedValue({
      ntp_config: { servers: ["pool.ntp.org"], enabled: true },
      status: { synchronized: true, stratum: 2 },
      associations: [{ remote: "pool.ntp.org", stratum: 2, tally: "*" }],
    });
    expect((await ntpCommand([], CTX)).association_count).toBe(1);

    mockCoreQuery.queryDnsRedirects.mockResolvedValueOnce({ count: 0, dns_redirects: [] });
    expect((await dnsRedirectsCommand([], CTX)).dns_redirects).toBe("0 DNS redirects found");

    mockCoreQuery.queryDnsRedirects.mockResolvedValueOnce({
      count: 1,
      dns_redirects: [{ domain: "ads.example.com", server: "0.0.0.0" }],
    });
    expect((await dnsRedirectsCommand([], CTX)).count).toBe(1);
  });

  it("handles ping, show, vlans, subscribers, audit, and firmware-snapshot", async () => {
    await expect(pingCommand([], CTX)).rejects.toThrow("target is required");
    mockCoreQuery.queryPing.mockResolvedValue({ ping: { sent: 3, received: 3 } });
    expect((await pingCommand(["192.0.2.1"], CTX)).target).toBe("192.0.2.1");

    await expect(showCommand([], CTX)).rejects.toThrow("show command is required");
    mockCoreQuery.queryCommand.mockResolvedValue({ command: "show clock", output: "c".repeat(2000) });
    expect((await showCommand(["clock"], CTX)).help).toBeDefined();
    expect((await showCommand(["clock", "--full"], CTX)).output).toHaveLength(2000);

    mockCoreQuery.queryVlans.mockResolvedValueOnce({ vlans: [] });
    expect((await vlansCommand([], CTX)).vlans).toBe("0 VLAN interfaces found");
    mockCoreQuery.queryVlans.mockResolvedValueOnce({
      vlans: [{ name: "vlan10", vlanId: 10, parent: "en2", ipAddress: "192.0.2.1/24", dhcpServer: true, status: "up" }],
    });
    expect((await vlansCommand([], CTX)).count).toBe(1);

    mockCoreQuery.querySubscribers.mockResolvedValueOnce({ subscribers: [] });
    expect((await subscribersCommand(["--category", "iot"], CTX)).subscribers).toContain("in category 'iot'");
    mockCoreQuery.querySubscribers.mockResolvedValueOnce({
      subscribers: [
        { mac: "aa:bb:cc:dd:ee:01", ip: "192.0.2.10", interface: "en2", name: "cam", vendor: "Acme", category: "iot" },
        { mac: "aa:bb:cc:dd:ee:02", ip: "192.0.2.11", interface: "en2", name: "hub", vendor: "Acme", category: "iot" },
      ],
    });
    expect((await subscribersCommand(["--limit", "1"], CTX)).count).toBe("1 of 2 total");

    const tmpFile = path.join(os.tmpdir(), `island-baseline-${Date.now()}.txt`);
    const localTmp = path.join(process.cwd(), ".tmp-audit-baseline.txt");
    fs.writeFileSync(localTmp, "hostname Island-1\n", "utf8");
    try {
      mockCoreQuery.queryAudit.mockResolvedValue({
        compliant: true,
        firmware_version: "4.1.0",
        interfaces_up: 2,
        interfaces_total: 2,
        vpn_peers_count: 1,
        checks: [],
        drift: { drifted: false },
        remediation_steps: [],
      });
      const auditRes = await auditCommand(["--baseline-file", ".tmp-audit-baseline.txt"], CTX);
      expect(auditRes.compliant).toBe(true);
      expect(auditRes.remediation_steps).toBe("0 remediation steps needed");
    } finally {
      fs.rmSync(localTmp, { force: true });
      fs.rmSync(tmpFile, { force: true });
    }

    mockCoreQuery.queryFirmwareSnapshot.mockResolvedValue({
      captured_at: "2026-12-04T00:00:00Z",
      version: { firmware: "4.1.0" },
      running_config: "z".repeat(2000),
      runbook: {
        readiness_passed: true,
        warnings: [],
        baseline_counts: { interfaces: 2 },
        steps: ["step1"],
        rollback_plan: ["rollback"],
      },
    });
    const snap = await firmwareSnapshotCommand([], CTX);
    expect(snap.readiness_passed).toBe(true);
    expect(snap.warnings).toBe("0 pre-flight warnings");
  });
});

describe("cli configure command", () => {
  it("validates actions, flags, --confirm, and compacts outputs", async () => {
    await expect(configureCommand([], CTX)).rejects.toThrow("configure action is required");
    await expect(configureCommand(["nope"], CTX)).rejects.toThrow("unknown configure action");
    await expect(configureCommand(["set-hostname", "extra", "--confirm"], CTX)).rejects.toThrow("unexpected argument");
    await expect(configureCommand(["set-hostname", "--bad", "1", "--confirm"], CTX)).rejects.toThrow("unknown flag");
    await expect(configureCommand(["set-hostname", "--hostname", "Island-1"], CTX)).rejects.toThrow("require --confirm");
    await expect(configureCommand(["set-hostname", "--confirm"], CTX)).rejects.toThrow("--hostname is required");

    mockDispatchConfigure.mockResolvedValue({
      applied: true,
      config_output: "raw",
      write_output: "ok",
      reservations: "raw string",
      ntp_config: "raw ntp",
    });

    const res = await configureCommand(
      ["add-dhcp", "--mac", "aa:bb:cc:dd:ee:01", "--ip", "192.0.2.10", "--hostname", "tv", "--confirm"],
      CTX,
    );
    expect(res.applied).toBe(true);
    expect(res.config_output).toBeUndefined();
    expect(res.reservations).toBeUndefined();
    expect(res.help).toEqual(["Run `island-axi dhcp` to list reservations"]);

    await configureCommand(
      ["set-syslog", "--server-ip", "192.0.2.50", "--port", "514", "--level", "5", "--protocol", "udp", "--confirm"],
      CTX,
    );
    await configureCommand(["set-led", "--level", "50", "--confirm"], CTX);
    await configureCommand(
      ["create-vlan", "--vlan-id", "10", "--parent", "en2", "--cidr", "192.0.2.1/24", "--dhcp-server", "--dhcp-lease", "3600", "--confirm"],
      CTX,
    );
    expect(mockDispatchConfigure).toHaveBeenCalledTimes(4);
  });
});
