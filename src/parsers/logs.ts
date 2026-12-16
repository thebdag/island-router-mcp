/**
 * parsers/logs.ts — Parse `show log` and `show syslog` output.
 */

export interface LogEntry {
  timestamp: string;
  severity: string;
  facility: string;
  message: string;
}

export interface SyslogConfig {
  server: string | null;
  port: number | null;
  level: string | null;
  protocol: string | null;
  enabled: boolean;
}

// Pre-compiled regexes for log parsing
const SYSLOG_RE = /^(\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2})\s+\S+\s+(\w+)\s+([^:\s]+):(.*)$/;
const SERVER_RE = /(?:syslog\s+)?server[:\s]+(\S+)/;
const PORT_RE = /port[:\s]+(\d+)/;
const LEVEL_RE = /level[:\s]+(\w+)/;
const PROTO_RE = /protocol[:\s]+(\w+)/;

function parseBracketLogEntry(line: string): LogEntry | undefined {
  const openBracket = line.indexOf("[");
  const closeBracket = line.indexOf("]", openBracket + 1);
  if (openBracket === -1 || closeBracket === -1) return undefined;

  const timestamp = line.slice(0, openBracket).trim();
  const severity = line.slice(openBracket + 1, closeBracket);
  if (
    !/^\w+$/.test(severity) ||
    timestamp.includes("]") ||
    (timestamp !== "" && timestamp.split(/\s+/).length !== 2)
  ) {
    return undefined;
  }

  return {
    timestamp,
    severity,
    facility: "",
    message: line.slice(closeBracket + 1).trimStart(),
  };
}

/**
 * Parse `show log` output into structured log entries.
 *
 * Output format varies, but typically:
 *   Apr  1 14:23:01 Router info kernel: ...
 *   or lines with severity in brackets: [info] message
 */
export function parseLogEntries(raw: string): LogEntry[] {
  const lines = raw.split("\n").filter((l) => l.trim());
  const results: LogEntry[] = [];

  for (const line of lines) {
    // Try standard syslog format: Month Day HH:MM:SS hostname severity facility: message
    const syslogMatch = SYSLOG_RE.exec(line);
    if (syslogMatch) {
      results.push({
        timestamp: (syslogMatch[1] ?? "").trim(),
        severity: syslogMatch[2] ?? "",
        facility: syslogMatch[3] ?? "",
        message: (syslogMatch[4] ?? "").trimStart(),
      });
      continue;
    }

    // Fallback: try bracketed severity: [info] message
    const bracketEntry = parseBracketLogEntry(line);
    if (bracketEntry) {
      results.push(bracketEntry);
      continue;
    }

    // Last resort: treat the whole line as a message
    if (line.trim() && !line.startsWith("---")) {
      results.push({
        timestamp: "",
        severity: "unknown",
        facility: "",
        message: line.trim(),
      });
    }
  }

  return results;
}

/**
 * Parse `show syslog` configuration output.
 *
 * Expected format (key-value lines):
 *   Syslog server: 192.168.2.50
 *   Port: 514
 *   Level: info
 *   Protocol: udp
 */
export function parseSyslogConfig(raw: string): SyslogConfig {
  const config: SyslogConfig = {
    server: null,
    port: null,
    level: null,
    protocol: null,
    enabled: false,
  };

  const lines = raw.split("\n");
  for (const line of lines) {
    const lower = line.toLowerCase();

    const serverMatch = SERVER_RE.exec(lower);
    // `No server configured`, `Server: none`, `Server not configured`
    if (serverMatch && !["none", "not", "configured"].includes(serverMatch[1] ?? "")) {
      // `<host>[:<port>]`
      const withPort = /^([^:]+):(\d+)$/.exec(serverMatch[1] ?? "");
      config.server = withPort?.[1] ?? serverMatch[1] ?? null;
      if (withPort) config.port = Number.parseInt(withPort[2] ?? "", 10);
      config.enabled = true;
    }

    const portMatch = PORT_RE.exec(lower);
    if (portMatch) config.port = Number.parseInt(portMatch[1] ?? "0", 10);

    const levelMatch = LEVEL_RE.exec(lower);
    if (levelMatch) config.level = levelMatch[1] ?? null;

    const protoMatch = PROTO_RE.exec(lower);
    if (protoMatch) config.protocol = protoMatch[1] ?? null;
  }

  return config;
}

/**
 * Syslog forwarding, field by field: the `syslog ...` lines of the running-config, then
 * `show syslog` for what they leave out (on fw 4.1.1 it does not list the server).
 *
 * The running-config wins a conflict. It holds the setting itself in a fixed syntax, while
 * `show syslog` is free text that may mention another server or level. A port from
 * `show syslog` is used only with the server it belongs to.
 */
export function resolveSyslogConfig(showSyslog: string, runningConfig: string): SyslogConfig {
  const shown = parseSyslogConfig(showSyslog);
  const lines = runningConfig.split("\n").filter((line) => /^\s*syslog\s/i.test(line));
  const saved = parseSyslogConfig(lines.join("\n"));
  const server = saved.server ?? shown.server;
  const shownPort = shown.server === null || shown.server === server ? shown.port : null;
  return {
    server,
    port: saved.port ?? shownPort,
    level: saved.level ?? shown.level,
    protocol: saved.protocol ?? shown.protocol,
    enabled: server !== null,
  };
}
