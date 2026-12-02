import { describe, expect, it } from "vitest";
import { parsePing, parseVersion } from "../src/parsers/system.js";

describe("parseVersion", () => {
  it("parses firmware 4.1 show version output", () => {
    const raw = `
Island Router firmware version 4.1
Model: IX2400
Serial number: ISL99887766
Uptime: 5 days, 12 hours, 4 minutes
Build date: 2026-11-01
Hostname: Island-Core
    `.trim();

    const result = parseVersion(raw);
    expect(result.firmware).toBe("4.1");
    expect(result.model).toBe("IX2400");
    expect(result.serialNumber).toBe("ISL99887766");
    expect(result.uptime).toBe("5 days, 12 hours, 4 minutes");
    expect(result.buildDate).toBe("2026-11-01");
    expect(result.hostname).toBe("Island-Core");
    expect(result.raw).toBe(raw);
  });

  it("parses baseline firmware 2.3.2 show version output", () => {
    const raw = `
Island Router firmware version 2.3.2
Model: IX2400
Serial number: ISL12345678
Uptime: 14 days, 3 hours, 22 minutes
Build date: 2026-01-15
Hostname: Router
    `.trim();

    const result = parseVersion(raw);
    expect(result.firmware).toBe("2.3.2");
    expect(result.model).toBe("IX2400");
    expect(result.serialNumber).toBe("ISL12345678");
    expect(result.uptime).toBe("14 days, 3 hours, 22 minutes");
    expect(result.buildDate).toBe("2026-01-15");
    expect(result.hostname).toBe("Router");
  });

  it("handles variations in formatting and key names", () => {
    const raw = `
Software Version: 4.1.0
Hardware: Island Pro Mini
Serial #: SN-445566
System Name: Branch-Office
    `.trim();

    const result = parseVersion(raw);
    expect(result.firmware).toBe("4.1.0");
    expect(result.model).toBe("Island Pro Mini");
    expect(result.serialNumber).toBe("SN-445566");
    expect(result.hostname).toBe("Branch-Office");
  });
});

describe("parsePing", () => {
  it("parses standard ICMP ping statistics and RTT output", () => {
    const raw = `
PING 8.8.8.8 (8.8.8.8): 56 data bytes
64 bytes from 8.8.8.8: icmp_seq=0 ttl=117 time=3.456 ms
64 bytes from 8.8.8.8: icmp_seq=1 ttl=117 time=3.123 ms
--- 8.8.8.8 ping statistics ---
5 packets transmitted, 5 packets received, 0% packet loss
round-trip min/avg/max = 3.123/3.456/3.789 ms
    `.trim();

    const result = parsePing(raw);
    expect(result.target).toBe("8.8.8.8");
    expect(result.sent).toBe(5);
    expect(result.received).toBe(5);
    expect(result.lost).toBe(0);
    expect(result.lossPercent).toBe(0);
    expect(result.ttl).toBe(117);
    expect(result.rttMin).toBe(3.123);
    expect(result.rttAvg).toBe(3.456);
    expect(result.rttMax).toBe(3.789);
  });

  it("handles ping statistics lines containing multiple percent characters", () => {
    const raw = `
PING 192.0.2.1 (192.0.2.1): 56 data bytes
--- 192.0.2.1 ping statistics ---
5 packets transmitted, 4 packets received, 20% packet loss (80% delivered)
round-trip min/avg/max = 1.0/2.0/3.0 ms
    `.trim();

    const result = parsePing(raw);
    expect(result.target).toBe("192.0.2.1");
    expect(result.sent).toBe(5);
    expect(result.received).toBe(4);
    expect(result.lost).toBe(1);
    expect(result.lossPercent).toBe(20);
  });
});
