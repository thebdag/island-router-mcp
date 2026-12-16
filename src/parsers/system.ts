/**
 * parsers/system.ts — Parse system-level CLI output:
 *   - `show version`
 *   - `ping <target>`
 *   - `show speedtest`
 */

// ─── Version ─────────────────────────────────────────────────────────────────

export interface VersionInfo {
  firmware: string;
  model: string;
  serialNumber: string;
  uptime: string;
  buildDate: string;
  hostname: string;
  raw: string;
}

/**
 * Parse `show version` output.
 *
 * Expected format varies, but typically includes lines like:
 *   Island Router firmware version 4.1 (or 2.3.2)
 *   Model: IX2400
 *   Serial number: ISL12345678
 *   Uptime: 14 days, 3 hours, 22 minutes
 *   Build date: 2026-01-15
 *   Hostname: Router
 */
export function parseVersion(raw: string): VersionInfo {
  const info: VersionInfo = {
    firmware: "",
    model: "",
    serialNumber: "",
    uptime: "",
    buildDate: "",
    hostname: "",
    raw,
  };

  const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);

  for (const line of lines) {
    // Firmware version
    const fwMatch = /(?:firmware|software|version)[:\s]+(.+)/i.exec(line);
    if (fwMatch && !info.firmware) {
      const captured = fwMatch[1]?.trim() ?? "";
      info.firmware = captured.replace(/^(?:firmware|software|version)[:\s]+/i, "").trim();
    }

    // Model
    const modelMatch = /^(?:model|hardware|platform)[:\s]+(.+)/i.exec(line);
    if (modelMatch) {
      info.model = modelMatch[1]?.trim() ?? "";
    }

    // Serial number
    const serialMatch = /serial(?:\s+(?:number|no\.?|#))?[:\s]+(\S+)/i.exec(line);
    if (serialMatch) {
      info.serialNumber = serialMatch[1] ?? "";
    }

    // Uptime
    const uptimeMatch = /uptime[:\s]+(.+)/i.exec(line);
    if (uptimeMatch) {
      info.uptime = uptimeMatch[1]?.trim() ?? "";
    }

    // Build date
    const buildMatch = /(?:build|compile)(?:\s+(?:date|time))?[:\s]+(.+)/i.exec(line);
    if (buildMatch) {
      info.buildDate = buildMatch[1]?.trim() ?? "";
    }

    // Hostname
    const hostMatch = /^(?:hostname|host\s*name|system\s*name)[:\s]+(\S+)/i.exec(line);
    if (hostMatch) {
      info.hostname = hostMatch[1] ?? "";
    }
  }

  return info;
}

// ─── Ping ────────────────────────────────────────────────────────────────────

export interface PingResult {
  target: string;
  sent: number;
  received: number;
  lost: number;
  lossPercent: number;
  rttMin: number | null;
  rttAvg: number | null;
  rttMax: number | null;
  ttl: number | null;
  raw: string;
}

function parsePacketCount(
  tokens: string[],
  label: "received" | "sent" | "transmitted",
): number | undefined {
  for (let index = 0; index < tokens.length - 1; index++) {
    const count = tokens[index];
    // "5 packets received", or just "5 received"
    const hasUnit = tokens[index + 1] === "packet" || tokens[index + 1] === "packets";
    if (
      /^\d+$/.test(count ?? "") &&
      tokens[index + (hasUnit ? 2 : 1)]?.toLowerCase() === label
    ) {
      return Number.parseInt(count!, 10);
    }
  }
  return undefined;
}

function parsePingStats(line: string): { sent: number; received: number; lossPercent: number } | undefined {
  const tokens = line.replaceAll(",", " ").replaceAll("%", " %").trim().split(/\s+/);
  const sent = parsePacketCount(tokens, "transmitted") ?? parsePacketCount(tokens, "sent");
  const received = parsePacketCount(tokens, "received");
  const percentIndex = tokens.indexOf("%");
  const lossPercent = Number.parseFloat(tokens[percentIndex - 1] ?? "");
  if (sent === undefined || received === undefined || !Number.isFinite(lossPercent)) return undefined;
  return { sent, received, lossPercent };
}

function parseRtt(line: string): [number, number, number] | undefined {
  const equalsIndex = line.indexOf("=");
  if (equalsIndex === -1) return undefined;

  const label = line.slice(0, equalsIndex).toLowerCase();
  if (!label.includes("round-trip") && !label.includes("rtt")) return undefined;

  const values = line.slice(equalsIndex + 1).trim().split(/[/\s]+/);
  if (values.length < 3) return undefined;

  const parsed = values.slice(0, 3).map((value) => Number.parseFloat(value));
  if (parsed.some((value) => !Number.isFinite(value))) return undefined;
  return [parsed[0]!, parsed[1]!, parsed[2]!];
}

/**
 * Parse ICMP ping output.
 *
 * Expected format:
 *   PING 8.8.8.8 (8.8.8.8): 56 data bytes
 *   64 bytes from 8.8.8.8: icmp_seq=0 ttl=117 time=3.456 ms
 *   ...
 *   --- 8.8.8.8 ping statistics ---
 *   5 packets transmitted, 5 packets received, 0% packet loss
 *   round-trip min/avg/max = 3.123/3.456/3.789 ms
 *
 * A ping stopped with Ctrl-C may echo `^C` before the statistics.
 */
export function parsePing(raw: string): PingResult {
  const result: PingResult = {
    target: "",
    sent: 0,
    received: 0,
    lost: 0,
    lossPercent: 0,
    rttMin: null,
    rttAvg: null,
    rttMax: null,
    ttl: null,
    raw,
  };

  const lines = raw.split("\n").map((l) => l.trim().replace(/^\^C/, "")).filter(Boolean);

  for (const line of lines) {
    // Target from first PING line
    const pingMatch = /^PING\s+(\S+)/i.exec(line);
    if (pingMatch) {
      result.target = pingMatch[1] ?? "";
    }

    // TTL from response lines
    if (result.ttl === null) {
      const ttlMatch = /ttl[=:](\d+)/i.exec(line);
      if (ttlMatch) {
        result.ttl = Number.parseInt(ttlMatch[1] ?? "0", 10);
      }
    }

    // Stats line: "5 packets transmitted, 5 packets received, 0% packet loss"
    const stats = parsePingStats(line);
    if (stats) {
      result.sent = stats.sent;
      result.received = stats.received;
      result.lossPercent = stats.lossPercent;
      result.lost = result.sent - result.received;
    }

    // RTT line: "round-trip min/avg/max = 3.123/3.456/3.789 ms"
    const rtt = parseRtt(line);
    if (rtt) {
      [result.rttMin, result.rttAvg, result.rttMax] = rtt;
    }
  }

  return result;
}

// ─── Speed Test ──────────────────────────────────────────────────────────────

export interface SpeedtestEntry {
  timestamp: string;
  download: number | null;    // Mbps
  upload: number | null;      // Mbps
  latency: number | null;     // ms
  server: string;
  interface: string;
  comment: string;
}

const SPEEDTEST_SEP_RE = /^[-=]{3,}/;

/** True when a line marks the start of a speedtest table body. */
function isSpeedtestTableStart(line: string): boolean {
  return (/download|upload/i.test(line) && /date|time|latency/i.test(line))
    || SPEEDTEST_SEP_RE.test(line);
}

/** Parse table-formatted speedtest output. */
function parseSpeedtestTable(lines: string[]): SpeedtestEntry[] {
  const results: SpeedtestEntry[] = [];
  let dataStarted = false;

  for (const line of lines) {
    if (!dataStarted) {
      if (isSpeedtestTableStart(line)) dataStarted = true;
      continue;
    }
    if (SPEEDTEST_SEP_RE.test(line)) continue;
    const entry = parseSpeedtestLine(line);
    if (entry) results.push(entry);
  }

  return results;
}

/** Apply one key-value speedtest field to the current partial entry. */
function applySpeedtestKvField(current: Partial<SpeedtestEntry>, line: string): boolean {
  const dlMatch = /download[:\s]+([0-9.]+)\s*(?:mbps|mb\/s|mbit)/i.exec(line);
  if (dlMatch) {
    current.download = Number.parseFloat(dlMatch[1] ?? "0");
    return true;
  }

  const ulMatch = /upload[:\s]+([0-9.]+)\s*(?:mbps|mb\/s|mbit)/i.exec(line);
  if (ulMatch) {
    current.upload = Number.parseFloat(ulMatch[1] ?? "0");
    return true;
  }

  const latMatch = /latency[:\s]+([0-9.]+)\s*(?:ms)?/i.exec(line);
  if (latMatch) {
    current.latency = Number.parseFloat(latMatch[1] ?? "0");
    return true;
  }

  const serverMatch = /server[:\s]+(.+)/i.exec(line);
  if (serverMatch) {
    current.server = serverMatch[1]?.trim() ?? "";
    return true;
  }

  const commentMatch = /comment[:\s]+(.+)/i.exec(line);
  if (commentMatch) {
    current.comment = commentMatch[1]?.trim() ?? "";
    return true;
  }

  return false;
}

/** Parse key-value formatted speedtest output. */
function parseSpeedtestKeyValue(lines: string[]): SpeedtestEntry[] {
  const results: SpeedtestEntry[] = [];
  let current: Partial<SpeedtestEntry> = {};

  for (const line of lines) {
    const dateMatch = /^(\d{4}[/-]\d{2}[/-]\d{2}\s+\d{2}:\d{2}(?::\d{2})?)/.exec(line);
    if (dateMatch) {
      if (current.download !== undefined || current.upload !== undefined) {
        results.push(finalizeSpeedtest(current));
      }
      current = { timestamp: dateMatch[1] ?? "" };
      continue;
    }
    applySpeedtestKvField(current, line);
  }

  if (current.download !== undefined || current.upload !== undefined) {
    results.push(finalizeSpeedtest(current));
  }

  return results;
}

/**
 * Parse `show speedtest` output.
 *
 * Expected format varies — could be table or key-value for each test run:
 *
 * Table format:
 *   Date/Time            Download   Upload   Latency  Server          Interface
 *   2026/04/01 15:23:01  94.5 Mbps  11.2 Mbps  3.2ms  speedtest.net  ethernet1
 *
 * Key-value format:
 *   Download: 94.5 Mbps
 *   Upload: 11.2 Mbps
 *   Latency: 3.2 ms
 */
export function parseSpeedtest(raw: string): SpeedtestEntry[] {
  const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);
  const isTable = lines.some((l) => /download\s+upload/i.test(l) || /date.*time.*download/i.test(l));
  return isTable ? parseSpeedtestTable(lines) : parseSpeedtestKeyValue(lines);
}

/** Try to parse a table-format speedtest line. */
function parseSpeedtestLine(line: string): SpeedtestEntry | null {
  // Look for a date/time prefix
  const dateMatch = /^(\d{4}[/-]\d{2}[/-]\d{2}\s+\d{2}:\d{2}(?::\d{2})?)/.exec(line);
  if (!dateMatch) return null;

  const timestamp = dateMatch[1] ?? "";
  const rest = line.slice(timestamp.length);

  // Extract numbers — likely download, upload, latency
  const numbers = rest.match(/[0-9.]+/g);
  if (!numbers || numbers.length < 2) return null;

  return {
    timestamp,
    download: Number.parseFloat(numbers[0] ?? "0"),
    upload: Number.parseFloat(numbers[1] ?? "0"),
    latency: numbers[2] ? Number.parseFloat(numbers[2]) : null,
    server: "",
    interface: "",
    comment: "",
  };
}

/** Finalize a partial speedtest entry with defaults. */
function finalizeSpeedtest(partial: Partial<SpeedtestEntry>): SpeedtestEntry {
  return {
    timestamp: partial.timestamp ?? "",
    download: partial.download ?? null,
    upload: partial.upload ?? null,
    latency: partial.latency ?? null,
    server: partial.server ?? "",
    interface: partial.interface ?? "",
    comment: partial.comment ?? "",
  };
}
