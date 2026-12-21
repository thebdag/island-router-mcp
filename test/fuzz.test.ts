/**
 * Property-based fuzz tests (fast-check) for Island Router security validators,
 * path confinement, command allowlist, and CLI output parsers.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ALLOWED_SHOW_COMMANDS,
  isCommandAllowed,
  normalizeShowCommand,
} from "../src/allowedCommands.js";
import {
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
  validateSafe,
  validateSingleToken,
  validateSyslogLevel,
  validateSyslogProtocol,
  validateVlanId,
} from "../src/core/validate.js";
import { PathAccessError, resolveLocalPath } from "../src/safePath.js";
import {
  parseDhcpReservationsCsv,
  parseDhcpReservationsTable,
} from "../src/parsers/dhcp.js";
import { parseDnsRedirects } from "../src/parsers/dnsRedirects.js";
import {
  parseInterfaceDetail,
  parseInterfaceSummary,
} from "../src/parsers/interfaces.js";
import { parseLogEntries, parseSyslogConfig } from "../src/parsers/logs.js";
import {
  parseNtpAssociations,
  parseNtpConfig,
  parseNtpStatus,
} from "../src/parsers/ntp.js";
import { parseNeighbors, parseRoutes } from "../src/parsers/routes.js";
import { parseSubscribers } from "../src/parsers/subscribers.js";
import {
  parsePing,
  parseSpeedtest,
  parseVersion,
} from "../src/parsers/system.js";
import { parseVlans } from "../src/parsers/vlans.js";
import { parseVpnPeers } from "../src/parsers/vpn.js";

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SHELL_META_RE = /[;&|`$(){}]/;

const controlCharArb = fc.oneof(
  fc.integer({ min: 0x00, max: 0x1f }).map((code) => String.fromCharCode(code)),
  fc.constant("\x7f"),
);

const shellMetaArb = fc.constantFrom(
  ";",
  "&",
  "|",
  "`",
  "$",
  "(",
  ")",
  "{",
  "}",
);

const ipv4Arb = fc
  .tuple(
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
  )
  .map(([a, b, c, d]) => `${a}.${b}.${c}.${d}`);

const hexByteArb = fc
  .integer({ min: 0, max: 255 })
  .map((n) => n.toString(16).padStart(2, "0"));

const macArb = fc
  .tuple(
    fc.array(hexByteArb, { minLength: 6, maxLength: 6 }),
    fc.constantFrom(":", "-", "."),
  )
  .map(([octets, sep]) => octets.join(sep));

describe("fuzz: input validators (src/core/validate.ts)", () => {
  it("validateSafe rejects every string containing control chars or shell metacharacters", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.oneof(controlCharArb, shellMetaArb),
        fc.string(),
        (prefix, badChar, suffix) => {
          const payload = `${prefix}${badChar}${suffix}`;
          expect(() => validateSafe(payload, "fuzz")).toThrow();
        },
      ),
      { numRuns: 200 },
    );
  });

  it("validateSafe accepts strings without control chars or shell metacharacters", () => {
    fc.assert(
      fc.property(
        fc.string().filter((s) => !CONTROL_CHAR_RE.test(s) && !SHELL_META_RE.test(s)),
        (safe) => {
          expect(() => validateSafe(safe, "fuzz")).not.toThrow();
        },
      ),
      { numRuns: 200 },
    );
  });

  it("validateSingleToken never permits whitespace, control chars, or empty strings", () => {
    fc.assert(
      fc.property(fc.string(), (input) => {
        const expectedValid =
          input.length > 0 &&
          !CONTROL_CHAR_RE.test(input) &&
          !SHELL_META_RE.test(input) &&
          !/\s/.test(input);
        if (expectedValid) {
          expect(() => validateSingleToken(input, "token")).not.toThrow();
        } else {
          expect(() => validateSingleToken(input, "token")).toThrow();
        }
      }),
      { numRuns: 250 },
    );
  });

  it("validateIp accepts valid IPv4 addresses and rejects invalid strings", () => {
    fc.assert(
      fc.property(ipv4Arb, (ip) => {
        expect(() => validateIp(ip)).not.toThrow();
      }),
      { numRuns: 150 },
    );

    fc.assert(
      fc.property(
        ipv4Arb,
        fc.oneof(controlCharArb, shellMetaArb, fc.constant(" "), fc.constant("/24")),
        (ip, trailing) => {
          expect(() => validateIp(`${ip}${trailing}`)).toThrow();
        },
      ),
      { numRuns: 150 },
    );
  });

  it("validateMac accepts valid MAC addresses and rejects arbitrary corrupted inputs", () => {
    fc.assert(
      fc.property(macArb, (mac) => {
        expect(() => validateMac(mac)).not.toThrow();
      }),
      { numRuns: 150 },
    );

    fc.assert(
      fc.property(macArb, fc.oneof(controlCharArb, shellMetaArb), (mac, bad) => {
        expect(() => validateMac(`${mac}${bad}`)).toThrow();
      }),
      { numRuns: 100 },
    );
  });

  it("validateCidr accepts valid IPv4/8..30 and rejects out-of-range prefixes", () => {
    fc.assert(
      fc.property(ipv4Arb, fc.integer({ min: 8, max: 30 }), (ip, prefix) => {
        expect(() => validateCidr(`${ip}/${prefix}`)).not.toThrow();
      }),
      { numRuns: 150 },
    );

    fc.assert(
      fc.property(
        ipv4Arb,
        fc.oneof(fc.integer({ min: -10, max: 7 }), fc.integer({ min: 31, max: 128 })),
        (ip, prefix) => {
          expect(() => validateCidr(`${ip}/${prefix}`)).toThrow();
        },
      ),
      { numRuns: 100 },
    );
  });

  it("string validators enforce strict character sets and never accept injection payloads", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.oneof(controlCharArb, shellMetaArb),
        fc.string(),
        (a, bad, b) => {
          const payload = `${a}${bad}${b}`;
          expect(() => validateHostname(payload)).toThrow();
          expect(() => validateDescription(payload)).toThrow();
          expect(() => validateDomain(payload)).toThrow();
          expect(() => validateInterfaceName(payload)).toThrow();
          expect(() => validateSyslogProtocol(payload)).toThrow();
          expect(() => validateDhcpScope(payload)).toThrow();
        },
      ),
      { numRuns: 150 },
    );
  });

  it("numeric validators enforce exact integer bounds", () => {
    fc.assert(
      fc.property(fc.double(), (n) => {
        const isInt = Number.isInteger(n);

        if (isInt && n >= 1 && n <= 65535) {
          expect(() => validatePort(n)).not.toThrow();
        } else {
          expect(() => validatePort(n)).toThrow();
        }

        if (isInt && n >= 0 && n <= 7) {
          expect(() => validateSyslogLevel(n)).not.toThrow();
        } else {
          expect(() => validateSyslogLevel(n)).toThrow();
        }

        if (isInt && n >= 0 && n <= 100) {
          expect(() => validateLedLevel(n)).not.toThrow();
        } else {
          expect(() => validateLedLevel(n)).toThrow();
        }

        if (isInt && n >= 1 && n <= 4094) {
          expect(() => validateVlanId(n)).not.toThrow();
        } else {
          expect(() => validateVlanId(n)).toThrow();
        }

        if (Number.isSafeInteger(n) && n >= 1) {
          expect(() => validateDhcpLease(n)).not.toThrow();
        } else {
          expect(() => validateDhcpLease(n)).toThrow();
        }
      }),
      { numRuns: 200 },
    );
  });
});

describe("fuzz: command allowlist (src/allowedCommands.ts)", () => {
  it("always allows canonical allowlist commands with or without 'show ' prefix", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ALLOWED_SHOW_COMMANDS),
        fc.boolean(),
        (cmd, dropShow) => {
          const input = dropShow ? cmd.slice("show ".length) : cmd;
          expect(isCommandAllowed(input)).toBe(true);
          expect(normalizeShowCommand(input).toLowerCase().startsWith("show ")).toBe(true);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("always rejects allowlisted commands suffixed with control chars or shell metacharacters", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ALLOWED_SHOW_COMMANDS),
        fc.oneof(controlCharArb, shellMetaArb),
        fc.string({ maxLength: 32 }),
        (cmd, bad, tail) => {
          expect(isCommandAllowed(`${cmd}${bad}${tail}`)).toBe(false);
          expect(isCommandAllowed(`${cmd} ${bad}${tail}`)).toBe(false);
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("fuzz: filesystem path confinement (src/safePath.ts)", () => {
  const roots = [process.cwd(), os.homedir()].map((root) => {
    const resolved = path.resolve(root);
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  });

  function isInsideAnyRoot(candidate: string): boolean {
    return roots.some((root) => {
      if (candidate === root) return true;
      const prefix = root.endsWith(path.sep) ? root : root + path.sep;
      return candidate.startsWith(prefix);
    });
  }

  it("rejects NUL-byte paths and absolute escapes outside cwd/home", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (a, b) => {
        expect(() => resolveLocalPath(`${a}\0${b}`, "fuzz")).toThrow(PathAccessError);
      }),
      { numRuns: 100 },
    );

    fc.assert(
      fc.property(
        fc.constantFrom("/etc", "/var", "/usr", "/proc", "/bin"),
        fc.stringMatching(/^[a-zA-Z0-9._-]{1,24}$/),
        (outsideDir, leaf) => {
          const target = `${outsideDir}/${leaf}`;
          if (!isInsideAnyRoot(target)) {
            expect(() => resolveLocalPath(target, "fuzz")).toThrow(PathAccessError);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("never returns a canonical path outside cwd or home for arbitrary path inputs", () => {
    const pathSegmentArb = fc.oneof(
      fc.constant(".."),
      fc.constant("."),
      fc.constant("~"),
      fc.stringMatching(/^[a-zA-Z0-9._-]{1,16}$/),
    );
    const candidatePathArb = fc
      .array(pathSegmentArb, { minLength: 1, maxLength: 8 })
      .map((segments) => segments.join("/"));

    fc.assert(
      fc.property(candidatePathArb, (candidate) => {
        try {
          const resolved = resolveLocalPath(candidate, "fuzz");
          expect(isInsideAnyRoot(resolved)).toBe(true);
        } catch (err) {
          expect(err).toBeInstanceOf(PathAccessError);
        }
      }),
      { numRuns: 150 },
    );
  });
});

describe("fuzz: CLI output parsers (src/parsers/*)", () => {
  const cliOutputArb = fc.oneof(
    fc.string({ maxLength: 512 }),
    fc
      .array(fc.string({ maxLength: 120 }), { minLength: 0, maxLength: 25 })
      .map((lines) => lines.join("\n")),
    fc
      .array(
        fc.constantFrom(
          "Interface Status Protocol Description",
          "ethernet1 up up WAN",
          "interface vlan10",
          "  parent ethernet2",
          "  ip address 192.0.2.1/24",
          "ip dns redirect example.com 0.0.0.0",
          "MAC,IP,Hostname,Interface,Status",
          "aa:bb:cc:dd:ee:ff,192.0.2.10,host,lan,active",
          "peer: abcdef=",
          "  endpoint: 198.51.100.1:51820",
          "64 bytes from 192.0.2.1: icmp_seq=1 ttl=64 time=1.23 ms",
          "Island Router firmware version 4.1",
          "{malformed json",
          "---",
          "",
        ),
        { minLength: 1, maxLength: 20 },
      )
      .map((lines) => lines.join("\n")),
  );

  it("never throws unhandled exceptions on arbitrary router output", () => {
    fc.assert(
      fc.property(cliOutputArb, (raw) => {
        expect(Array.isArray(parseDhcpReservationsCsv(raw))).toBe(true);
        expect(Array.isArray(parseDhcpReservationsTable(raw))).toBe(true);
        expect(Array.isArray(parseDnsRedirects(raw))).toBe(true);
        expect(Array.isArray(parseInterfaceSummary(raw))).toBe(true);
        expect(Array.isArray(parseInterfaceDetail(raw))).toBe(true);
        expect(Array.isArray(parseLogEntries(raw))).toBe(true);
        expect(typeof parseSyslogConfig(raw)).toBe("object");
        expect(typeof parseNtpConfig(raw)).toBe("object");
        expect(typeof parseNtpStatus(raw)).toBe("object");
        expect(Array.isArray(parseNtpAssociations(raw))).toBe(true);
        expect(Array.isArray(parseRoutes(raw))).toBe(true);
        expect(Array.isArray(parseNeighbors(raw))).toBe(true);
        expect(
          Array.isArray(
            parseSubscribers({
              dhcpdStatsRaw: raw,
              historyRaw: raw,
            }),
          ),
        ).toBe(true);
        expect(typeof parseVersion(raw)).toBe("object");
        expect(typeof parsePing(raw)).toBe("object");
        expect(Array.isArray(parseSpeedtest(raw))).toBe(true);
        expect(Array.isArray(parseVlans(raw))).toBe(true);
        expect(typeof parseVpnPeers(raw)).toBe("object");
      }),
      { numRuns: 150 },
    );
  });
});
