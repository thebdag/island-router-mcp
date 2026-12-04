import { describe, expect, it } from "vitest";
import { parseDhcpReservationsCsv, parseDhcpReservationsTable } from "../src/parsers/dhcp.js";
import { parseDnsRedirects } from "../src/parsers/dnsRedirects.js";
import { parseInterfaceDetail, parseInterfaceSummary } from "../src/parsers/interfaces.js";
import { parseLogEntries, parseSyslogConfig } from "../src/parsers/logs.js";
import { parseNtpAssociations, parseNtpConfig, parseNtpStatus } from "../src/parsers/ntp.js";
import { parseNeighbors, parseRoutes } from "../src/parsers/routes.js";
import { parsePing, parseSpeedtest, parseVersion } from "../src/parsers/system.js";
import { parseVpnPeers } from "../src/parsers/vpn.js";

describe("parsers/system", () => {
  it("parses show version fields", () => {
    const raw = [
      "Island Router firmware version: 4.1.2",
      "Model: IX2400",
      "Serial number: ISL12345678",
      "Uptime: 14 days, 3 hours, 22 minutes",
      "Build date: 2026-01-15",
      "Hostname: Island-HQ",
    ].join("\n");

    const info = parseVersion(raw);
    expect(info.firmware).toBe("4.1.2");
    expect(info.model).toBe("IX2400");
    expect(info.serialNumber).toBe("ISL12345678");
    expect(info.uptime).toBe("14 days, 3 hours, 22 minutes");
    expect(info.buildDate).toBe("2026-01-15");
    expect(info.hostname).toBe("Island-HQ");
    expect(info.raw).toBe(raw);
  });

  it("parses ICMP ping statistics, TTL, and RTT", () => {
    const raw = [
      "PING 192.0.2.1 (192.0.2.1): 56 data bytes",
      "64 bytes from 192.0.2.1: icmp_seq=0 ttl=64 time=1.23 ms",
      "64 bytes from 192.0.2.1: icmp_seq=1 ttl=64 time=1.50 ms",
      "--- 192.0.2.1 ping statistics ---",
      "5 packets transmitted, 4 packets received, 20% packet loss",
      "round-trip min/avg/max = 1.10/1.45/2.20 ms",
    ].join("\n");

    const res = parsePing(raw);
    expect(res.target).toBe("192.0.2.1");
    expect(res.sent).toBe(5);
    expect(res.received).toBe(4);
    expect(res.lost).toBe(1);
    expect(res.lossPercent).toBe(20);
    expect(res.ttl).toBe(64);
    expect(res.rttMin).toBeCloseTo(1.1);
    expect(res.rttAvg).toBeCloseTo(1.45);
    expect(res.rttMax).toBeCloseTo(2.2);
  });

  it("parses ping with sent wording and missing rtt", () => {
    const raw = [
      "PING 198.51.100.1",
      "3 packets sent, 0 packets received, 100% packet loss",
      "rtt = invalid/line",
    ].join("\n");

    const res = parsePing(raw);
    expect(res.sent).toBe(3);
    expect(res.received).toBe(0);
    expect(res.lost).toBe(3);
    expect(res.rttAvg).toBeNull();
  });

  it("parses table-formatted show speedtest output", () => {
    const raw = [
      "Date/Time            Download   Upload   Latency",
      "------------------------------------------------",
      "2026/04/01 15:23:01  94.5 Mbps  11.2 Mbps  3.2ms",
      "2026-04-02 10:00     100.0 Mbps 20.5 Mbps",
      "not a valid row",
    ].join("\n");

    const entries = parseSpeedtest(raw);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      timestamp: "2026/04/01 15:23:01",
      download: 94.5,
      upload: 11.2,
      latency: 3.2,
    });
    expect(entries[1]).toMatchObject({
      timestamp: "2026-04-02 10:00",
      download: 100,
      upload: 20.5,
      latency: null,
    });
  });

  it("parses key-value formatted show speedtest output across multiple runs", () => {
    const raw = [
      "2026/04/01 08:00:00",
      "Download: 500.2 Mbps",
      "Upload: 450.1 Mbps",
      "Latency: 4.5 ms",
      "Server: speed.example.net",
      "Comment: morning test",
      "2026/04/01 12:00:00",
      "Download: 480.0 Mb/s",
      "Upload: 410.0 Mbit",
      "Ignored line",
    ].join("\n");

    const entries = parseSpeedtest(raw);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      timestamp: "2026/04/01 08:00:00",
      download: 500.2,
      upload: 450.1,
      latency: 4.5,
      server: "speed.example.net",
      comment: "morning test",
    });
    expect(entries[1]).toMatchObject({
      timestamp: "2026/04/01 12:00:00",
      download: 480,
      upload: 410,
      latency: null,
    });
  });
});

describe("parsers/dhcp", () => {
  it("parses CSV reservations with header row and skips noise", () => {
    const raw = [
      "Router# show ip dhcp-reservations csv",
      "MAC,IP Address,Hostname,Interface,Status",
      "---",
      "aa:bb:cc:dd:ee:01,192.0.2.10,printer,en2,active",
      "aa:bb:cc:dd:ee:02,192.0.2.11,nas,en2,leased",
      "malformed",
      ",192.0.2.12,missing-mac",
    ].join("\n");

    const rows = parseDhcpReservationsCsv(raw);
    expect(rows).toEqual([
      {
        mac: "aa:bb:cc:dd:ee:01",
        ip: "192.0.2.10",
        hostname: "printer",
        interface: "en2",
        status: "active",
      },
      {
        mac: "aa:bb:cc:dd:ee:02",
        ip: "192.0.2.11",
        hostname: "nas",
        interface: "en2",
        status: "leased",
      },
    ]);
  });

  it("parses headerless CSV in both MAC,IP and IP,MAC order", () => {
    const raw = [
      "aa:bb:cc:dd:ee:01,192.0.2.10,cam-1,en2,active",
      "192.0.2.11,aa:bb:cc:dd:ee:02,cam-2,en2,active",
      "bad,row,ignored",
    ].join("\n");

    const rows = parseDhcpReservationsCsv(raw);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ mac: "aa:bb:cc:dd:ee:01", ip: "192.0.2.10", hostname: "cam-1" });
    expect(rows[1]).toMatchObject({ mac: "aa:bb:cc:dd:ee:02", ip: "192.0.2.11", hostname: "cam-2" });
  });

  it("parses table-formatted DHCP reservations", () => {
    const raw = [
      "MAC Address        IP Address    Hostname  Interface  Status",
      "------------------------------------------------------------",
      "aa:bb:cc:dd:ee:01  192.0.2.20    tv        en2        active lease",
      "192.0.2.21         aa:bb:cc:dd:ee:02  speaker  en3    static",
      "---",
      "invalid",
      "foo bar",
    ].join("\n");

    const rows = parseDhcpReservationsTable(raw);
    expect(rows).toEqual([
      {
        mac: "aa:bb:cc:dd:ee:01",
        ip: "192.0.2.20",
        hostname: "tv",
        interface: "en2",
        status: "active lease",
      },
      {
        mac: "aa:bb:cc:dd:ee:02",
        ip: "192.0.2.21",
        hostname: "speaker",
        interface: "en3",
        status: "static",
      },
    ]);
  });
});

describe("parsers/vpn", () => {
  it("parses WireGuard-style show vpns output", () => {
    const raw = [
      "interface: wg0",
      "  public key: PUBKEY_SERVER",
      "  listening port: 51820",
      "",
      "peer: PEER_KEY_1",
      "  name: branch-office",
      "  endpoint: 198.51.100.10:51820",
      "  allowed ips: 10.10.0.2/32, 10.20.0.0/24",
      "  latest handshake: 1 minute, 3 seconds ago",
      "  transfer: 1.5 MiB received, 2 GiB sent",
      "",
      "peer: PEER_KEY_2",
      "  endpoint: 203.0.113.5:51820",
      "  transfer: 500 KiB received, 250 B sent",
    ].join("\n");

    const vpn = parseVpnPeers(raw);
    expect(vpn.interfaceName).toBe("wg0");
    expect(vpn.publicKey).toBe("PUBKEY_SERVER");
    expect(vpn.listeningPort).toBe(51820);
    expect(vpn.peers).toHaveLength(2);
    expect(vpn.peers[0]).toMatchObject({
      id: "PEER_KEY_1",
      name: "branch-office",
      endpoint: "198.51.100.10:51820",
      remoteIp: "10.10.0.2/32",
      status: "active",
      rxBytes: Math.round(1.5 * 1024 * 1024),
      txBytes: 2 * 1024 * 1024 * 1024,
      latestHandshake: "1 minute, 3 seconds ago",
    });
    expect(vpn.peers[1]).toMatchObject({
      id: "PEER_KEY_2",
      status: "inactive",
      rxBytes: 500 * 1024,
      txBytes: 250,
    });
  });

  it("falls back to table-formatted show vpns output", () => {
    const raw = [
      "ID   Name     Endpoint             Status  Handshake",
      "-----------------------------------------------------",
      "1    office   198.51.100.20:51820  up      2m ago",
      "2    remote   203.0.113.9:51820    down",
    ].join("\n");

    const vpn = parseVpnPeers(raw);
    expect(vpn.peers).toHaveLength(2);
    expect(vpn.peers[0]).toMatchObject({
      id: "1",
      name: "office",
      endpoint: "198.51.100.20:51820",
      status: "up",
      latestHandshake: "2m ago",
    });
    expect(vpn.peers[1]).toMatchObject({
      id: "2",
      name: "remote",
      status: "down",
    });
  });
});

describe("parsers/ntp", () => {
  it("parses show ntp config and deduplicates servers", () => {
    const raw = [
      "ntp server 0.pool.ntp.org",
      "NTP server: 1.pool.ntp.org,",
      "server 0.pool.ntp.org",
      "server none",
      "ntp server not configured",
    ].join("\n");

    const cfg = parseNtpConfig(raw);
    expect(cfg).toEqual({
      servers: ["0.pool.ntp.org", "1.pool.ntp.org"],
      enabled: true,
    });
  });

  it("parses show ntp status", () => {
    const raw = [
      "Sync status: synchronized",
      "Reference ID    : 192.0.2.123",
      "Stratum         : 2",
      "Root delay      : 0.0125 seconds",
      "Offset          : -0.00045 seconds",
      "Jitter          : 0.0012 seconds",
      "Precision       : -23",
      "Poll interval   : 64 s",
    ].join("\n");

    const status = parseNtpStatus(raw);
    expect(status).toEqual({
      synchronized: true,
      stratum: 2,
      refId: "192.0.2.123",
      offset: -0.00045,
      jitter: 0.0012,
      rootDelay: 0.0125,
      precision: "-23",
      pollInterval: "64 s",
    });
  });

  it("marks unsynchronized status when stratum is 16", () => {
    const status = parseNtpStatus("Sync status: not synchronized\nStratum: 16\n");
    expect(status.synchronized).toBe(false);
    expect(status.stratum).toBe(16);
  });

  it("parses show ntp associations table", () => {
    const raw = [
      "     remote           refid      st t when poll reach   delay   offset  jitter",
      "==============================================================================",
      "*ntp1.example.com   .GPS.      1 u   36   64  377    1.234   +0.567   0.123",
      "+ntp2.example.com   192.0.2.1  2 u   42   64  377    2.345   -0.123   0.456",
      "short line",
    ].join("\n");

    const assocs = parseNtpAssociations(raw);
    expect(assocs).toHaveLength(2);
    expect(assocs[0]).toMatchObject({
      tally: "*",
      remote: "ntp1.example.com",
      refid: ".GPS.",
      stratum: 1,
      type: "u",
      delay: 1.234,
      offset: 0.567,
      jitter: 0.123,
    });
    expect(assocs[1]).toMatchObject({
      tally: "+",
      remote: "ntp2.example.com",
      stratum: 2,
      offset: -0.123,
    });
  });
});

describe("parsers/interfaces", () => {
  it("parses show interface summary table", () => {
    const raw = [
      "Interface         Status  Protocol  Description",
      "-----------------------------------------------",
      "en1               up      up        Primary WAN",
      "en2               up      up        Core LAN",
      "en3               down    down",
    ].join("\n");

    const summary = parseInterfaceSummary(raw);
    expect(summary).toEqual([
      { name: "en1", status: "up", protocol: "up", description: "Primary WAN" },
      { name: "en2", status: "up", protocol: "up", description: "Core LAN" },
      { name: "en3", status: "down", protocol: "down", description: "" },
    ]);
  });

  it("parses show interface detailed blocks", () => {
    const raw = [
      "en1 is up, line protocol is up",
      "  Hardware is Ethernet, address is aa:bb:cc:dd:ee:01",
      "  MTU 1500 bytes, BW 1000Mb/s, Duplex full",
      "  123456 bytes input, 987654 bytes output",
      "  1000 packets input, 2000 packets output",
      "  3 input errors, 1 output errors",
      "en2 is down, line protocol is down",
      "  MTU 1500",
    ].join("\n");

    const details = parseInterfaceDetail(raw);
    expect(details).toHaveLength(2);
    expect(details[0]).toEqual({
      name: "en1",
      status: "up",
      mtu: 1500,
      macAddress: "aa:bb:cc:dd:ee:01",
      rxBytes: 123456,
      txBytes: 987654,
      rxPackets: 1000,
      txPackets: 2000,
      rxErrors: 3,
      txErrors: 1,
      speed: "1000mb/s,",
      duplex: "full",
    });
    expect(details[1]).toMatchObject({
      name: "en2",
      status: "down",
      mtu: 1500,
      macAddress: null,
    });
  });
});

describe("parsers/routes", () => {
  it("parses connected and via routes", () => {
    const raw = [
      "Codes: C - connected, S - static",
      "Gateway of last resort is 198.51.100.1",
      "---",
      "C    192.0.2.0/24 is directly connected, en2",
      "S*   0.0.0.0/0 [1/0] via 198.51.100.1, en1",
      "S    203.0.113.0/24 via 198.51.100.254 en1",
    ].join("\n");

    const routes = parseRoutes(raw);
    expect(routes).toEqual([
      {
        destination: "192.0.2.0",
        mask: "/24",
        gateway: "directly connected",
        interface: "en2",
        metric: null,
        type: "C",
      },
      {
        destination: "0.0.0.0",
        mask: "/0",
        gateway: "198.51.100.1",
        interface: "en1",
        metric: 1,
        type: "S*",
      },
      {
        destination: "203.0.113.0",
        mask: "/24",
        gateway: "198.51.100.254",
        interface: "en1",
        metric: null,
        type: "S",
      },
    ]);
  });

  it("parses both inline Island neighbor format and tabular ARP format", () => {
    const inlineRaw = [
      "IP 192.0.2.10 en2 (vlan10) MAC AA:BB:CC:DD:EE:01 REACHABLE ref 2 age 15 apple-tv",
      "IP 192.0.2.11 en2 MAC aa:bb:cc:dd:ee:02 STALE",
    ].join("\n");

    const inline = parseNeighbors(inlineRaw);
    expect(inline).toEqual([
      {
        ip: "192.0.2.10",
        mac: "aa:bb:cc:dd:ee:01",
        interface: "en2",
        state: "REACHABLE",
        hostname: "apple-tv",
      },
      {
        ip: "192.0.2.11",
        mac: "aa:bb:cc:dd:ee:02",
        interface: "en2",
        state: "STALE",
        hostname: undefined,
      },
    ]);

    const tableRaw = [
      "IP Address      MAC Address        Interface  State",
      "----------------------------------------------------",
      "192.0.2.50      AA:BB:CC:DD:EE:50  en2        REACHABLE",
    ].join("\n");

    expect(parseNeighbors(tableRaw)).toEqual([
      {
        ip: "192.0.2.50",
        mac: "aa:bb:cc:dd:ee:50",
        interface: "en2",
        state: "REACHABLE",
      },
    ]);
  });
});

describe("parsers/logs", () => {
  it("parses syslog, bracketed, and fallback log entries", () => {
    const raw = [
      "Apr  1 14:23:01 Router info kernel: eth0 link up",
      "2026-04-01 14:24:00 [warning] high cpu load",
      "[error] dhcp pool exhausted",
      "plain diagnostic message",
      "---",
    ].join("\n");

    const entries = parseLogEntries(raw);
    expect(entries).toEqual([
      {
        timestamp: "Apr  1 14:23:01",
        severity: "info",
        facility: "kernel",
        message: "eth0 link up",
      },
      {
        timestamp: "2026-04-01 14:24:00",
        severity: "warning",
        facility: "",
        message: "high cpu load",
      },
      {
        timestamp: "",
        severity: "error",
        facility: "",
        message: "dhcp pool exhausted",
      },
      {
        timestamp: "",
        severity: "unknown",
        facility: "",
        message: "plain diagnostic message",
      },
    ]);
  });

  it("parses show syslog config", () => {
    const cfg = parseSyslogConfig(
      "Syslog server: 192.0.2.50\nPort: 514\nLevel: 5\nProtocol: udp\n",
    );
    expect(cfg).toEqual({
      server: "192.0.2.50",
      port: 514,
      level: "5",
      protocol: "udp",
      enabled: true,
    });

    const disabled = parseSyslogConfig("Syslog server: none\n");
    expect(disabled.enabled).toBe(false);
    expect(disabled.server).toBeNull();
  });
});

describe("parsers/dnsRedirects", () => {
  it("extracts ip dns redirect entries from running-config", () => {
    const raw = [
      "hostname Island-HQ",
      "ip dns redirect ads.example.com 0.0.0.0",
      "  ip dns redirect internal.example.org 192.0.2.53",
      "interface en1",
    ].join("\n");

    expect(parseDnsRedirects(raw)).toEqual([
      { domain: "ads.example.com", server: "0.0.0.0" },
      { domain: "internal.example.org", server: "192.0.2.53" },
    ]);
  });
});
