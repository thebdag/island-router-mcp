/** Shared input validators for Island Router actions. */

export function validateMac(mac: string): void {
  if (!/^([0-9a-fA-F]{2}[:\-.]){5}[0-9a-fA-F]{2}$/.test(mac)) {
    throw new Error(`Invalid MAC: '${mac}'`);
  }
}

export function validateIp(ip: string): void {
  if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) {
    throw new Error(`Invalid IP: '${ip}'`);
  }
  const octets = ip.split(".").map((n) => Number.parseInt(n, 10));
  if (octets.some((o) => o < 0 || o > 255)) {
    throw new Error(`Invalid IP: '${ip}' (octets must be 0–255)`);
  }
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SHELL_META_RE = /[;&|`$(){}]/;

export function validateSafe(value: string, label: string): void {
  if (CONTROL_CHAR_RE.test(value)) {
    throw new Error(`Invalid ${label} — contains control characters`);
  }
  if (SHELL_META_RE.test(value)) {
    throw new Error(`Invalid ${label} — contains shell metacharacters`);
  }
}

export function validateSingleToken(value: string, label: string): void {
  validateSafe(value, label);
  if (!value || /\s/.test(value)) {
    throw new Error(
      `Invalid ${label}: '${value}' (must be a single non-empty token without whitespace)`,
    );
  }
}

export function validateHostname(hostname: string): void {
  validateSafe(hostname, "hostname");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/.test(hostname)) {
    throw new Error(
      `Invalid hostname: '${hostname}' (expected 1–63 RFC-style characters [a-zA-Z0-9._-], starting with alphanumeric)`,
    );
  }
}

export function validatePort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port: '${port}' (must be an integer 1–65535)`);
  }
}

export function validateSyslogLevel(level: number): void {
  if (!Number.isInteger(level) || level < 0 || level > 7) {
    throw new Error(`Invalid syslog level: '${level}' (must be an integer 0–7)`);
  }
}

export function validateSyslogProtocol(protocol: string): "udp" | "tcp" {
  validateSafe(protocol, "protocol");
  const normalized = protocol.toLowerCase();
  if (normalized !== "udp" && normalized !== "tcp") {
    throw new Error(`Invalid syslog protocol: '${protocol}' (must be 'udp' or 'tcp')`);
  }
  return normalized;
}

export function validateLedLevel(level: number): void {
  if (!Number.isInteger(level) || level < 0 || level > 100) {
    throw new Error(`Invalid led_level: '${level}' (must be an integer 0–100)`);
  }
}

export function validateDhcpLease(lease: number): void {
  if (!Number.isSafeInteger(lease) || lease < 1) {
    throw new Error(`Invalid dhcp_lease: '${lease}' (must be a positive integer in seconds)`);
  }
}

export function validateDescription(desc: string): void {
  validateSafe(desc, "description");
  if (/["\\]/.test(desc)) {
    throw new Error("Invalid description — cannot contain double quotes or backslashes");
  }
  if (desc.length > 128) {
    throw new Error(
      `Invalid description — exceeds maximum length of 128 characters (got ${desc.length})`,
    );
  }
}

export function validateDomain(domain: string): void {
  validateSafe(domain, "domain");
  if (!/^[\w.*-]+$/.test(domain)) {
    throw new Error(`Invalid domain: '${domain}'`);
  }
}

export function requireParam(value: string | undefined, name: string): string {
  if (!value) throw new Error(`'${name}' required`);
  return value;
}

export function validateVlanId(vlanId: number): void {
  if (!Number.isInteger(vlanId) || vlanId < 1 || vlanId > 4094) {
    throw new Error(`Invalid vlan_id: '${vlanId}' (must be an integer 1–4094)`);
  }
}

export function validateInterfaceName(iface: string): void {
  validateSafe(iface, "interface");
  if (!/^[a-zA-Z][a-zA-Z0-9._-]{0,31}$/.test(iface)) {
    throw new Error(`Invalid interface name: '${iface}'`);
  }
}

export function validateCidr(cidr: string): void {
  const parts = cidr.split("/");
  if (parts.length !== 2) {
    throw new Error(`Invalid CIDR: '${cidr}' (expected <ipv4>/<prefix>, e.g. 192.0.2.1/24)`);
  }
  validateIp(parts[0] ?? "");
  const bits = Number.parseInt(parts[1] ?? "", 10);
  if (!Number.isInteger(bits) || bits < 8 || bits > 30 || String(bits) !== parts[1]) {
    throw new Error(`Invalid CIDR prefix length in '${cidr}' (must be 8–30)`);
  }
}

export function validateDhcpScope(scope: string): void {
  if (!/^\d{1,4}-(\d{1,4})?$/.test(scope)) {
    throw new Error(`Invalid dhcp_scope: '${scope}' (expected '<low>-<high>' or '<low>-', e.g. '50-250')`);
  }
}
