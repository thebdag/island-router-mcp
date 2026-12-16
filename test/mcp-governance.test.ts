import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { DeviceConfig, ShellSession } from "../src/islandSsh.js";

const mockOpenSession = vi.fn();
const mockCloseSession = vi.fn();
const mockRunCommand = vi.fn();

vi.mock("../src/islandSsh.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/islandSsh.js")>();
  return {
    ...actual,
    openSession: (...args: unknown[]) => mockOpenSession(...args),
    closeSession: (...args: unknown[]) => mockCloseSession(...args),
    runCommand: (...args: unknown[]) => mockRunCommand(...args),
  };
});

import {
  auditWriteAttempt,
  configureAuditSink,
  markDenied,
  redactParams,
  type AuditRecord,
} from "../src/core/audit.js";
import { dispatchConfigure } from "../src/core/configure.js";
import { isReadOnlyMode, ReadOnlyModeError } from "../src/core/readOnly.js";
import { createInventoryLoader } from "../src/devices.js";
import { createIslandMcpServer } from "../src/mcpServer.js";
import { configureCommand } from "../src/cli/commands/configure.js";

const DEV: DeviceConfig = {
  id: "edge-1",
  host: "192.0.2.1",
  port: 22,
  username: "admin",
  authMethod: "password",
};

const TMP_INV = path.join(process.cwd(), ".tmp-mcp-governance-devices.json");
const TMP_AUDIT = path.join(process.cwd(), ".tmp-island-audit.jsonl");

let auditLines: string[];

/** Mode bits and text of the audit file, read through one fd (no path-based check-then-use). */
function readAuditFile(): { mode: number; text: string } {
  const fd = fs.openSync(TMP_AUDIT, "r");
  try {
    const text = fs.readFileSync(fd, "utf8");
    return { mode: fs.fstatSync(fd).mode & 0o777, text };
  } finally {
    fs.closeSync(fd);
  }
}

function auditRecords(): AuditRecord[] {
  return auditLines.map((line) => JSON.parse(line) as AuditRecord);
}

beforeEach(() => {
  vi.clearAllMocks();
  auditLines = [];
  configureAuditSink((line) => auditLines.push(line));
  mockOpenSession.mockResolvedValue({ closed: false } as unknown as ShellSession);
  mockRunCommand.mockImplementation(async (_s: unknown, cmd: string) =>
    cmd === "show running-config" ? "hostname lab\nled level 40" :
    cmd === "write memory" ? "Configuration saved" : "",
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  configureAuditSink(() => {});
  fs.rmSync(TMP_INV, { force: true });
  fs.rmSync(TMP_AUDIT, { force: true });
});

async function connect(getDevices: () => DeviceConfig[] = () => [DEV]) {
  const server = createIslandMcpServer({ version: "0.0.0-test", getDevices });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> };

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = (await client.callTool({ name, arguments: args })) as ToolResult;
  let payload: unknown = result.content[0]?.text;
  try {
    payload = JSON.parse(String(payload));
  } catch {
    // plain text
  }
  return { result, payload: payload as Record<string, unknown> };
}

describe("MCP error semantics", () => {
  it("flags tool errors with isError: true and keeps the structured payload", async () => {
    const client = await connect();

    const badParam = await call(client, "island_query", {
      device_id: "edge-1",
      action: "ping",
      params: { bogus: 1 },
    });
    expect(badParam.result.isError).toBe(true);
    expect(badParam.payload).toHaveProperty("error");

    const unknownDevice = await call(client, "island_query", { device_id: "nope", action: "status" });
    expect(unknownDevice.result.isError).toBe(true);
    expect(String(unknownDevice.payload.error)).toContain("Unknown device_id 'nope'");

    const unknownAction = await call(client, "island_actions", { action: "no_such_action" });
    expect(unknownAction.result.isError).toBe(true);

    const ok = await call(client, "island_list_devices", {});
    expect(ok.result.isError).toBeUndefined();
    expect(ok.payload).toEqual([{ id: "edge-1", host: "192.0.2.1", port: 22, description: null }]);
  });

  it("rejects a wrong confirmation_phrase as an error without touching SSH", async () => {
    const client = await connect();
    const { result } = await call(client, "island_configure", {
      device_id: "edge-1",
      action: "set_hostname",
      confirmation_phrase: "yes please",
      params: { hostname: "lab" },
    });
    expect(result.isError).toBe(true);
    expect(mockOpenSession).not.toHaveBeenCalled();
  });

  it("returns router rejections as isError with nothing persisted", async () => {
    mockRunCommand.mockImplementation(async (_s: unknown, cmd: string) =>
      cmd.startsWith("hostname") ? "% Invalid input detected" : "",
    );
    const client = await connect();
    const { result, payload } = await call(client, "island_configure", {
      device_id: "edge-1",
      action: "set_hostname",
      confirmation_phrase: "apply_change",
      params: { hostname: "lab" },
    });
    expect(result.isError).toBe(true);
    expect(String(payload.error)).toContain("startup-config was not overwritten");
    expect(mockRunCommand.mock.calls.map((c) => c[1])).not.toContain("write memory");
  });
});

describe("read-only mode", () => {
  it("parses ISLAND_READ_ONLY", () => {
    expect(isReadOnlyMode({})).toBe(false);
    expect(isReadOnlyMode({ ISLAND_READ_ONLY: "false" })).toBe(false);
    for (const on of ["true", "TRUE", "1", "yes", "on"]) {
      expect(isReadOnlyMode({ ISLAND_READ_ONLY: on })).toBe(true);
    }
  });

  it("blocks island_configure before SSH, keeps reads working, and audits a denial", async () => {
    vi.stubEnv("ISLAND_READ_ONLY", "true");
    const client = await connect();

    const tools = await client.listTools();
    const configureTool = tools.tools.find((t) => t.name === "island_configure");
    expect(configureTool?.description).toContain("read-only");

    const { result, payload } = await call(client, "island_configure", {
      device_id: "edge-1",
      action: "add_dhcp",
      confirmation_phrase: "apply_change",
      params: { mac: "aa:bb:cc:dd:ee:01", ip: "192.0.2.10" },
    });
    expect(result.isError).toBe(true);
    expect(payload.read_only).toBe(true);
    expect(String(payload.error)).toContain("ISLAND_READ_ONLY");
    expect(mockOpenSession).not.toHaveBeenCalled();

    expect(auditRecords()).toEqual([
      expect.objectContaining({
        surface: "mcp",
        device_id: "edge-1",
        action: "add_dhcp",
        status: "denied",
      }),
    ]);

    mockRunCommand.mockResolvedValue("en1 up up WAN");
    const read = await call(client, "island_query", { device_id: "edge-1", action: "interfaces" });
    expect(read.result.isError).toBeUndefined();
  });

  it("blocks dispatchConfigure for every caller", async () => {
    vi.stubEnv("ISLAND_READ_ONLY", "1");
    await expect(dispatchConfigure(DEV, { action: "set_led", led_level: 5 })).rejects.toBeInstanceOf(
      ReadOnlyModeError,
    );
    expect(mockOpenSession).not.toHaveBeenCalled();
    expect(auditRecords()[0]).toMatchObject({ surface: "core", status: "denied" });
  });

  it("blocks island-axi configure with READ_ONLY", async () => {
    vi.stubEnv("ISLAND_READ_ONLY", "true");
    await expect(
      configureCommand(["set-hostname", "--hostname", "lab", "--confirm"], { devices: [DEV] }),
    ).rejects.toMatchObject({ code: "READ_ONLY" });
    expect(mockOpenSession).not.toHaveBeenCalled();
    expect(auditRecords()[0]).toMatchObject({ surface: "axi", status: "denied", action: "set_hostname" });
  });
});

describe("audit log", () => {
  it("writes exactly one JSON line per MCP write attempt with all fields", async () => {
    const client = await connect();
    await call(client, "island_configure", {
      device_id: "edge-1",
      action: "set_hostname",
      confirmation_phrase: "apply_change",
      params: { hostname: "lab" },
    });
    await call(client, "island_configure", {
      device_id: "missing",
      action: "set_hostname",
      confirmation_phrase: "apply_change",
      params: { hostname: "lab" },
    });

    expect(auditLines).toHaveLength(2);
    for (const line of auditLines) {
      expect(line).not.toContain("\n");
    }
    const [ok, failed] = auditRecords();
    expect(Object.keys(ok!).sort()).toEqual(
      [
        "action",
        "actor",
        "device_id",
        "duration_ms",
        "params",
        "router_user",
        "status",
        "surface",
        "timestamp",
      ].sort(),
    );
    expect(ok).toMatchObject({
      surface: "mcp",
      device_id: "edge-1",
      router_user: DEV.username,
      action: "set_hostname",
      params: { hostname: "lab" },
      status: "ok",
    });
    // Who asked: this machine's user and the MCP client's self-reported name.
    expect(ok!.actor).toMatchObject({
      machine: os.hostname(),
      pid: process.pid,
      client: "test-client/1.0.0",
      label: null,
    });
    expect(ok!.actor.os_user === null || typeof ok!.actor.os_user === "string").toBe(true);
    // The device lookup failed, so no router login was used.
    expect(failed).toMatchObject({ router_user: null, actor: { client: "test-client/1.0.0" } });
    expect(Number.isNaN(Date.parse(ok!.timestamp))).toBe(false);
    expect(typeof ok!.duration_ms).toBe("number");
    expect(failed).toMatchObject({ device_id: "missing", status: "error" });
    expect(failed!.error).toContain("Unknown device_id");
  });

  it("labels records with ISLAND_AUDIT_ACTOR (trimmed, redacted, bounded)", async () => {
    vi.stubEnv("ISLAND_AUDIT_ACTOR", "  nightly-cron\n" + "x".repeat(200));
    await auditWriteAttempt({ surface: "axi", action: "set_led" }, async () => "ok");
    const [record] = auditRecords();
    expect(record!.actor.label!.startsWith("nightly-cron ")).toBe(true);
    expect(record!.actor.label!.length).toBeLessThanOrEqual(64);
    expect(record!.actor.client).toBeNull();
  });

  it.each([
    ["a change that was not confirmed", { applied: null, warning: "Not confirmed" }, "unconfirmed"],
    ["a removal the router still shows", { removed: false, warning: "still listed" }, "unconfirmed"],
    ["a saved change that cannot be read back", { configured: true, verified: null, warning: "not verified" }, "ok"],
    ["an update with nothing to install", { updated: false }, "ok"],
  ])("records the outcome of %s", async (_name, result, status) => {
    await auditWriteAttempt({ surface: "axi", action: "set_led" }, async () => result);
    const [record] = auditRecords();
    expect(record!.status).toBe(status);
    expect(record!.warning).toBe((result as { warning?: string }).warning);
  });

  it("audits island-axi writes (ok, and denied without --confirm)", async () => {
    await configureCommand(["set-led", "--level", "40", "--confirm"], { devices: [DEV] });
    await expect(
      configureCommand(["set-led", "--level", "40"], { devices: [DEV] }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    expect(auditRecords()).toEqual([
      expect.objectContaining({ surface: "axi", device_id: "edge-1", action: "set_led", status: "ok" }),
      expect.objectContaining({ surface: "axi", action: "set_led", status: "denied" }),
    ]);
    expect(auditRecords()[0]!.params).toMatchObject({ led_level: 40 });
  });

  it("redacts secrets from params and errors", () => {
    const redacted = redactParams({
      action: "update",
      url: "https://admin:hunter2@fw.example.com/fw.bin?token=abc123&v=2",
      password: "hunter2",
      api_key: "k",
      nested: { secret: "s", ok: "fine" },
      description: "a\nb",
      long: "x".repeat(400),
    });
    const json = JSON.stringify(redacted);
    expect(json).not.toContain("hunter2");
    expect(json).not.toContain("abc123");
    expect(redacted).not.toHaveProperty("action");
    expect(redacted.url).toBe("https://[REDACTED]@fw.example.com/fw.bin?token=[REDACTED]&v=2");
    expect(redacted.password).toBe("[REDACTED]");
    expect(redacted.api_key).toBe("[REDACTED]");
    expect(redacted.nested).toEqual({ secret: "[REDACTED]", ok: "fine" });
    expect(redacted.description).toBe("a b");
    expect(String(redacted.long).length).toBeLessThan(300);
  });

  it("redacts every secret-looking query parameter, including %-encoded names", () => {
    const urls = [
      "https://fw.example/fw.bin?passwd=hunter2",
      "https://fw.example/fw.bin?v=1&client_secret=hunter2",
      "https://fw.example/fw.bin?Pass%77ord=hunter2",
      "https://fw.example/fw.bin?X-Amz-Signature=hunter2&X-Amz-Credential=hunter2",
      "https://fw.example/fw.bin?sig=hunter2#passphrase=hunter2",
      "https://fw.example/fw.bin?oauth_token=hunter2;session_id=hunter2",
    ];
    for (const url of urls) {
      expect(String(redactParams({ url }).url), url).not.toContain("hunter2");
    }
    // Ordinary parameters are kept.
    expect(redactParams({ url: "https://fw.example/fw.bin?version=4.2&author=me" }).url).toBe(
      "https://fw.example/fw.bin?version=4.2&author=me",
    );
    expect(redactParams({ client_secret: "x", passphrase: "y", Authorization: "z" })).toEqual({
      client_secret: "[REDACTED]",
      passphrase: "[REDACTED]",
      Authorization: "[REDACTED]",
    });
  });

  it("redacts credentials that appear in error messages", async () => {
    await expect(
      auditWriteAttempt({ surface: "core", action: "update", params: {} }, async () => {
        throw new Error("download failed for https://u:p4ss@host/fw.bin");
      }),
    ).rejects.toThrow();
    expect(auditLines[0]).not.toContain("p4ss");

    await expect(
      auditWriteAttempt({ surface: "core", action: "update", params: {} }, async () => {
        throw new Error("404 for https://host/fw.bin?passwd=hunter2");
      }),
    ).rejects.toThrow();
    expect(auditLines[1]).not.toContain("hunter2");
  });

  it("records nested attempts once (outermost wins) and marks denials", async () => {
    await auditWriteAttempt({ surface: "mcp", action: "set_led" }, () =>
      auditWriteAttempt({ surface: "core", action: "set_led" }, async () => "ok"),
    );
    await expect(
      auditWriteAttempt({ surface: "axi", action: "set_led" }, async () => {
        throw markDenied(new Error("no"));
      }),
    ).rejects.toThrow("no");
    expect(auditRecords().map((r) => [r.surface, r.status])).toEqual([
      ["mcp", "ok"],
      ["axi", "denied"],
    ]);
  });

  it("writes [island-audit] lines to stderr by default and never to stdout", async () => {
    configureAuditSink(undefined);
    vi.stubEnv("ISLAND_AUDIT_LOG", "");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await auditWriteAttempt({ surface: "mcp", deviceId: "edge-1", action: "set_led" }, async () => "ok");
    const line = String(stderr.mock.calls[0]?.[0]);
    expect(line.startsWith("[island-audit] {")).toBe(true);
    expect(line.endsWith("\n")).toBe(true);
    expect(JSON.parse(line.slice("[island-audit] ".length))).toMatchObject({ status: "ok" });
    expect(stdout).not.toHaveBeenCalled();
  });

  it("appends JSON lines to ISLAND_AUDIT_LOG with owner-only permissions", async () => {
    configureAuditSink(undefined);
    vi.stubEnv("ISLAND_AUDIT_LOG", TMP_AUDIT);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await auditWriteAttempt({ surface: "mcp", action: "set_led" }, async () => "ok");
    await auditWriteAttempt({ surface: "axi", action: "set_ntp" }, async () => "ok");

    const audit = readAuditFile();
    const lines = audit.text.trim().split("\n");
    expect(lines.map((l) => (JSON.parse(l) as AuditRecord).action)).toEqual(["set_led", "set_ntp"]);
    expect(stderr).not.toHaveBeenCalled();
    if (process.platform !== "win32") {
      expect(audit.mode).toBe(0o600);
    }
  });

  it.skipIf(process.platform === "win32")(
    "tightens an existing ISLAND_AUDIT_LOG that other users can read to 0600",
    async () => {
      const created = fs.openSync(TMP_AUDIT, "w", 0o644);
      fs.fchmodSync(created, 0o644); // umask may have narrowed the create mode
      fs.closeSync(created);
      configureAuditSink(undefined);
      vi.stubEnv("ISLAND_AUDIT_LOG", TMP_AUDIT);
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      await auditWriteAttempt({ surface: "mcp", action: "set_led" }, async () => "ok");

      const audit = readAuditFile();
      expect(audit.mode).toBe(0o600);
      expect(audit.text).toContain('"action":"set_led"');
      const output = stderr.mock.calls.map((c) => String(c[0])).join("");
      expect(output).toContain("permissions tightened to 0600");
      expect(output).not.toContain("[island-audit] {");
    },
  );

  it("falls back to stderr when ISLAND_AUDIT_LOG is not a regular file", async () => {
    fs.mkdirSync(TMP_AUDIT);
    try {
      configureAuditSink(undefined);
      vi.stubEnv("ISLAND_AUDIT_LOG", TMP_AUDIT);
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      await auditWriteAttempt({ surface: "mcp", action: "set_led" }, async () => "ok");
      const output = stderr.mock.calls.map((c) => String(c[0])).join("");
      expect(output).toContain("cannot append to ISLAND_AUDIT_LOG");
      expect(output).toContain("[island-audit] {");
    } finally {
      fs.rmSync(TMP_AUDIT, { recursive: true, force: true });
    }
  });

  it("falls back to stderr when ISLAND_AUDIT_LOG points outside the allowed directories", async () => {
    configureAuditSink(undefined);
    vi.stubEnv("ISLAND_AUDIT_LOG", "/etc/island-audit.jsonl");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await auditWriteAttempt({ surface: "mcp", action: "set_led" }, async () => "ok");
    const output = stderr.mock.calls.map((c) => String(c[0])).join("");
    expect(output).toContain("ISLAND_AUDIT_LOG rejected");
    expect(output).toContain("[island-audit] {");
  });
});

describe("inventory reload in the MCP server", () => {
  it("picks up devices.json edits without a restart and reports broken edits as errors", async () => {
    fs.writeFileSync(TMP_INV, JSON.stringify([DEV]));
    const client = await connect(createInventoryLoader(TMP_INV));

    expect((await call(client, "island_list_devices", {})).payload).toHaveLength(1);

    fs.writeFileSync(TMP_INV, JSON.stringify([DEV, { ...DEV, id: "edge-2", host: "192.0.2.2" }]));
    const bump = new Date(Date.now() + 5_000);
    fs.utimesSync(TMP_INV, bump, bump);
    const listed = await call(client, "island_list_devices", {});
    expect((listed.payload as unknown as Array<{ id: string }>).map((d) => d.id)).toEqual([
      "edge-1",
      "edge-2",
    ]);

    fs.writeFileSync(TMP_INV, "[{ not json");
    const later = new Date(Date.now() + 10_000);
    fs.utimesSync(TMP_INV, later, later);
    const broken = await call(client, "island_list_devices", {});
    expect(broken.result.isError).toBe(true);
    expect(String(broken.payload.error)).toContain("Invalid device inventory");
    expect(String(broken.payload.help)).toContain("without a restart");
  });
});
