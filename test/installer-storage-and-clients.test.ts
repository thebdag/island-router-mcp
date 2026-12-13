import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { InstallerDeps, PromptAdapter } from "../src/installer/prompts.js";
import type { SecretStore } from "../src/credentialStore.js";
import { InventoryError, loadDevices, resolveDevice, resolveInventoryPath } from "../src/devices.js";
import {
  buildMcpServerEntry,
  detectAiHosts,
  patchAiHostConfig,
  runAiClientsStep,
} from "../src/installer/steps/aiClients.js";
import { migrateEnvPassword, readEnvFile } from "../src/installer/steps/credentials.js";
import {
  atomicWriteFileSync,
  backupCorruptInventory,
  detectExistingConfig,
  ensureConfigRoot,
  formatEnvValue,
  readExistingDevices,
  upsertDeviceInventory,
  upsertEnvFile,
  validateConfigRootInput,
} from "../src/installer/steps/storage.js";
import { PathAccessError } from "../src/safePath.js";

describe("installer storage, confinement, and AI client patching", () => {
  let tempHome: string;
  let origHome: string | undefined;
  let origInventoryEnv: string | undefined;

  beforeEach(() => {
    origHome = process.env["HOME"];
    origInventoryEnv = process.env["ISLAND_DEVICE_INVENTORY"];
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "island-installer-test-"));
    process.env["HOME"] = tempHome;
    delete process.env["ISLAND_DEVICE_INVENTORY"];
  });

  afterEach(() => {
    if (origHome === undefined) {
      delete process.env["HOME"];
    } else {
      process.env["HOME"] = origHome;
    }
    if (origInventoryEnv === undefined) {
      delete process.env["ISLAND_DEVICE_INVENTORY"];
    } else {
      process.env["ISLAND_DEVICE_INVENTORY"] = origInventoryEnv;
    }
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("enforces 0700 config root, 0600 .env, single-quoted special passwords, and zero passwords in devices.json (REQ-002, REQ-011, REQ-NFR-003)", () => {
    const configRoot = ensureConfigRoot(path.join(tempHome, ".island-router"));
    const devicesPath = path.join(configRoot, "devices.json");
    const envPath = path.join(configRoot, ".env");

    upsertDeviceInventory(devicesPath, {
      id: "island-edge-1",
      host: "192.168.2.1",
      port: 22,
      username: "admin",
      authMethod: "password",
      description: "Primary Router",
    });

    upsertEnvFile(envPath, {
      ROUTER_IP: "192.168.2.1",
      ROUTER_PASS: "p@ss!w^rd&1",
    });

    const devicesJson = JSON.parse(fs.readFileSync(devicesPath, "utf8")) as Array<
      Record<string, unknown>
    >;
    expect(devicesJson).toHaveLength(1);
    expect(devicesJson[0]).not.toHaveProperty("password");
    expect(JSON.stringify(devicesJson)).not.toContain("p@ss!w^rd&1");

    const envContent = fs.readFileSync(envPath, "utf8");
    expect(envContent).toContain("ROUTER_PASS='p@ss!w^rd&1'");

    if (process.platform !== "win32") {
      expect(fs.statSync(configRoot).mode & 0o777).toBe(0o700);
      expect(fs.statSync(envPath).mode & 0o777).toBe(0o600);
    }
  });

  it("rejects path traversal outside home/cwd (REQ-NFR-003)", () => {
    expect(() => ensureConfigRoot("../../../../../../etc/island-router")).toThrow(
      PathAccessError,
    );
    expect(() => ensureConfigRoot("/etc/island-router")).toThrow(PathAccessError);
  });

  it("quotes env values with special characters safely", () => {
    expect(formatEnvValue("p@ss!w^rd&1")).toBe("'p@ss!w^rd&1'");
    expect(formatEnvValue("plain123")).toBe("plain123");
    expect(formatEnvValue("has space")).toBe("'has space'");
  });

  it("prevents newline injection and rejects NUL bytes in .env values", () => {
    const lfFormatted = formatEnvValue("pass\nINJECTED=evil");
    expect(lfFormatted).toBe('"pass\\nINJECTED=evil"');
    expect(lfFormatted).not.toContain("\n");

    const crlfFormatted = formatEnvValue("pass\r\nINJECTED=evil");
    expect(crlfFormatted).toBe('"pass\\r\\nINJECTED=evil"');
    expect(crlfFormatted).not.toMatch(/[\r\n]/);

    expect(formatEnvValue('a\\b"$c\nd', "compose")).toBe('"a\\\\b\\"\\$c\\nd"');
    expect(() => formatEnvValue("bad\0value")).toThrow(/NUL/);

    const dir = ensureConfigRoot(path.join(tempHome, ".island-router"));
    const envPath = path.join(dir, ".env");
    upsertEnvFile(envPath, {
      ROUTER_PASS: "legit\nINJECTED_KEY=pwned\r\nOTHER=1",
    });

    const lines = fs.readFileSync(envPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe('ROUTER_PASS="legit\\nINJECTED_KEY=pwned\\r\\nOTHER=1"');
    expect(lines.some((l) => l.startsWith("INJECTED_KEY="))).toBe(false);
    if (process.platform !== "win32") {
      expect(fs.statSync(envPath).mode & 0o777).toBe(0o600);
    }
  });

  it("writes router .env values that dotenv reads back exactly", () => {
    const dir = ensureConfigRoot(path.join(tempHome, ".island-router"));
    const envPath = path.join(dir, ".env");
    const values = [
      "a\\b'c",
      `q"uote's`,
      "d$ollar'",
      "it's\\x",
      `it's"x`,
      "it's\\nlit",
      "p@ss!w^rd&1",
      "x#y",
      "has space",
      "pass\nINJECTED=evil",
    ];
    for (const v of values) {
      fs.rmSync(envPath, { force: true });
      upsertEnvFile(envPath, { ROUTER_PASS: v });
      const raw = fs.readFileSync(envPath, "utf8");
      expect(raw.trim().split("\n")).toHaveLength(1);
      expect(readEnvFile(envPath)["ROUTER_PASS"]).toBe(v);
      expect(Object.keys(readEnvFile(envPath))).toEqual(["ROUTER_PASS"]);
    }
  });

  it("refuses values that mix every quote style instead of storing a wrong password", () => {
    expect(() => formatEnvValue("a'b\"c`d")).toThrow(/mixes/);
    expect(() => formatEnvValue("a'b\"c`d")).toThrow(/OS keychain/);
  });

  it("moves a quote-heavy password into the keychain exactly", async () => {
    const dir = ensureConfigRoot(path.join(tempHome, ".island-router"));
    const envPath = path.join(dir, ".env");
    const password = `q"uote's`;
    upsertEnvFile(envPath, { ROUTER_PASS: password });

    const data = new Map<string, string>();
    const store: SecretStore = {
      label: "Test Keychain",
      get: async (account) => data.get(account),
      set: async (account, secret) => {
        data.set(account, secret);
      },
      delete: async (account) => {
        data.delete(account);
      },
    };
    const res = await migrateEnvPassword(
      store,
      envPath,
      [
        {
          id: "island-edge-1",
          host: "192.168.2.1",
          port: 22,
          username: "admin",
          authMethod: "password",
        },
      ],
      process.platform,
    );
    expect(res.status).toBe("moved");
    expect([...data.values()]).toEqual([password]);
  });

  it("makes the router just set up the default device in devices.json", () => {
    const dir = ensureConfigRoot(path.join(tempHome, ".island-router"));
    const devicesPath = path.join(dir, "devices.json");
    upsertDeviceInventory(devicesPath, {
      id: "admin",
      host: "192.168.2.1",
      port: 22,
      username: "admin",
      authMethod: "key",
      privateKeyPath: path.join(tempHome, ".ssh", "id_ed25519"),
    });
    upsertDeviceInventory(devicesPath, {
      id: "island-edge-1",
      host: "192.168.2.1",
      port: 22,
      username: "admin",
      authMethod: "password",
    });

    const devices = loadDevices(devicesPath);
    expect(devices.map((d) => d.id)).toEqual(["island-edge-1", "admin"]);
    expect(resolveDevice(devices).id).toBe("island-edge-1");

    // Updating an entry in place keeps it first and does not duplicate it.
    upsertDeviceInventory(devicesPath, { ...devices[0]!, host: "192.168.2.2" });
    expect(loadDevices(devicesPath).map((d) => d.id)).toEqual(["island-edge-1", "admin"]);
  });

  it("keeps registering other AI hosts when one host config cannot be written (F12)", async () => {
    // A regular file where Cursor's config folder should be makes the write fail.
    fs.writeFileSync(path.join(tempHome, ".cursor"), "not a folder");
    const notes: Array<{ msg: string; title?: string }> = [];
    const prompts = {
      spinner: () => ({ start: () => {}, message: () => {}, stop: () => {} }),
      multiselect: async () => ["cursor", "antigravity"],
      isCancel: (v: unknown): v is symbol => typeof v === "symbol",
      success: () => {},
      warn: () => {},
      note: (msg: string, title?: string) => notes.push({ msg, title }),
    } as unknown as PromptAdapter;
    const changes: string[] = [];

    const results = await runAiClientsStep(
      {
        prompts,
        exec: { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
        homeDir: tempHome,
        platform: "linux",
        env: {},
        now: () => new Date("2026-12-10T00:00:00Z"),
        serverEntrypoint: "/opt/island-router-mcp/build/server.js",
      } as unknown as InstallerDeps,
      path.join(tempHome, ".island-router", "devices.json"),
      (what) => changes.push(what),
    );

    const cursor = results.find((r) => r.id === "cursor");
    expect(cursor?.status).toBe("manual");
    expect(cursor?.error).toBeTruthy();
    expect(cursor?.manualSnippet).toContain("island-router-mcp");
    const antigravity = results.find((r) => r.id === "antigravity");
    expect(antigravity?.status).toBe("configured");
    // Each registered host is reported as it lands, so a cancel mid-step still lists it.
    expect(changes).toEqual([`Registered island-router-mcp in ${antigravity?.name}`]);
    expect(notes[0]?.title).toBe(`Add this to ${cursor?.configPath} by hand`);
  });

  it("only accepts a custom config directory inside the home directory", () => {
    expect(validateConfigRootInput(path.join(process.cwd(), "tmp-root"), tempHome)).toContain(
      "must be inside your home directory",
    );
    expect(validateConfigRootInput(path.join(tempHome, "custom"), tempHome)).toBeUndefined();
    expect(validateConfigRootInput("/etc/island-router", tempHome)).toBeDefined();
  });

  it("preserves prior target bytes and cleans up temp file on atomic write failure (REQ-ERR-005)", () => {
    const dir = ensureConfigRoot(path.join(tempHome, ".island-router"));
    const target = path.join(dir, "devices.json");
    fs.writeFileSync(target, '{"prior":true}\n', "utf8");

    expect(() =>
      atomicWriteFileSync(target, '{"corrupt":', {
        hooks: {
          renameSync: () => {
            throw new Error("Simulated disk failure during rename");
          },
        },
      }),
    ).toThrow("Simulated disk failure");

    expect(fs.readFileSync(target, "utf8")).toBe('{"prior":true}\n');
    const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  });

  it("is idempotent across repeated upserts of devices.json and .env (REQ-NFR-002)", () => {
    const dir = ensureConfigRoot(path.join(tempHome, ".island-router"));
    const devicesPath = path.join(dir, "devices.json");
    const envPath = path.join(dir, ".env");

    for (let i = 0; i < 2; i++) {
      upsertDeviceInventory(devicesPath, {
        id: "island-edge-1",
        host: "192.168.2.1",
        port: 22,
        username: "admin",
        authMethod: "password",
      });
      upsertEnvFile(envPath, {
        ROUTER_IP: "192.168.2.1",
        ROUTER_PASS: "p@ss!w^rd&1",
      });
    }

    const devices = JSON.parse(fs.readFileSync(devicesPath, "utf8")) as unknown[];
    expect(devices).toHaveLength(1);
    const lines = fs.readFileSync(envPath, "utf8").trim().split("\n");
    expect(lines.filter((l) => l.startsWith("ROUTER_PASS="))).toHaveLength(1);
    expect(lines.filter((l) => l.startsWith("ROUTER_IP="))).toHaveLength(1);
  });

  it("falls back to ~/.island-router/devices.json in resolveInventoryPath when cwd has no devices.json", () => {
    const dir = ensureConfigRoot(path.join(tempHome, ".island-router"));
    const homeDevices = path.join(dir, "devices.json");
    fs.writeFileSync(homeDevices, "[]\n", "utf8");

    // Only verify fallback when repo cwd doesn't have a local devices.json
    if (!fs.existsSync(path.resolve("devices.json"))) {
      expect(resolveInventoryPath()).toBe(homeDevices);
    }
  });

  it("detects and patches Cursor, Claude Desktop (macOS/Windows), and Antigravity with timestamped backups (REQ-013, REQ-014)", () => {
    const cursorDir = path.join(tempHome, ".cursor");
    const antigravityDir = path.join(tempHome, ".gemini", "antigravity");
    fs.mkdirSync(cursorDir, { recursive: true });
    fs.mkdirSync(antigravityDir, { recursive: true });

    const cursorFile = path.join(cursorDir, "mcp.json");
    const preEditCursor = JSON.stringify(
      { mcpServers: { github: { command: "npx", args: ["-y", "github-mcp"] } } },
      null,
      2,
    );
    fs.writeFileSync(cursorFile, preEditCursor, "utf8");

    const hostsDarwin = detectAiHosts(tempHome, "darwin", {});
    expect(hostsDarwin.find((h) => h.id === "claude-desktop")?.configPath).toContain(
      path.join("Library", "Application Support", "Claude", "claude_desktop_config.json"),
    );

    const hostsWin = detectAiHosts(tempHome, "win32", { APPDATA: "C:\\Users\\op\\AppData\\Roaming" });
    expect(hostsWin.find((h) => h.id === "claude-desktop")?.configPath).toContain(
      "claude_desktop_config.json",
    );

    const cursorHost = hostsDarwin.find((h) => h.id === "cursor")!;
    const antigravityHost = hostsDarwin.find((h) => h.id === "antigravity")!;
    expect(cursorHost.detected).toBe(true);
    expect(antigravityHost.detected).toBe(true);

    const entry = buildMcpServerEntry(
      "/opt/island-router-mcp/build/server.js",
      path.join(tempHome, ".island-router", "devices.json"),
    );
    const fixedNow = new Date("2026-12-01T14:15:00Z");

    const cursorRes = patchAiHostConfig(cursorHost, entry, { now: fixedNow, platform: "linux" });
    expect(cursorRes.status).toBe("configured");
    expect(cursorRes.backupPath).toBe(`${cursorFile}.bak.20261201T141500Z`);
    expect(fs.readFileSync(cursorRes.backupPath!, "utf8")).toBe(preEditCursor);

    const updatedCursor = JSON.parse(fs.readFileSync(cursorFile, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(updatedCursor.mcpServers["github"]).toBeDefined();
    expect(updatedCursor.mcpServers["island-router-mcp"]).toEqual(entry);

    const agRes = patchAiHostConfig(antigravityHost, entry, { now: fixedNow, platform: "linux" });
    expect(agRes.status).toBe("configured");
    const updatedAg = JSON.parse(fs.readFileSync(antigravityHost.configPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(updatedAg["island-router-mcp"]).toEqual(entry);
    expect(updatedAg["mcpServers"]).toBeUndefined();
  });

  it("leaves malformed MCP JSON unmodified and returns manual snippet while other hosts succeed (REQ-ERR-004)", () => {
    const cursorDir = path.join(tempHome, ".cursor");
    const antigravityDir = path.join(tempHome, ".gemini", "antigravity");
    fs.mkdirSync(cursorDir, { recursive: true });
    fs.mkdirSync(antigravityDir, { recursive: true });

    const cursorFile = path.join(cursorDir, "mcp.json");
    const brokenBytes = "{ invalid json";
    fs.writeFileSync(cursorFile, brokenBytes, "utf8");

    const hosts = detectAiHosts(tempHome, "linux", {});
    const entry = buildMcpServerEntry(
      "/opt/island-router-mcp/build/server.js",
      path.join(tempHome, ".island-router", "devices.json"),
    );
    const now = new Date("2026-12-01T14:15:00Z");

    const cursorRes = patchAiHostConfig(hosts.find((h) => h.id === "cursor")!, entry, {
      now,
      platform: "linux",
    });
    expect(cursorRes.status).toBe("malformed");
    expect(cursorRes.manualSnippet).toContain('"island-router-mcp"');
    expect(fs.readFileSync(cursorFile, "utf8")).toBe(brokenBytes);

    const agRes = patchAiHostConfig(hosts.find((h) => h.id === "antigravity")!, entry, {
      now,
      platform: "linux",
    });
    expect(agRes.status).toBe("configured");
  });

  describe("unusable devices.json is never silently overwritten", () => {
    const ROUTER = {
      id: "island-edge-1",
      host: "192.168.2.1",
      port: 22,
      username: "admin",
      authMethod: "password" as const,
    };

    function inventoryPath(): string {
      const dir = ensureConfigRoot(path.join(tempHome, ".island-router"));
      return path.join(dir, "devices.json");
    }

    it("reads a missing file as empty and a valid file as its devices", () => {
      const devicesPath = inventoryPath();
      expect(readExistingDevices(devicesPath)).toEqual([]);
      fs.writeFileSync(devicesPath, JSON.stringify([ROUTER]));
      expect(readExistingDevices(devicesPath)).toEqual([ROUTER]);
    });

    it("throws InventoryError for broken JSON or invalid entries, without quoting file content", () => {
      const devicesPath = inventoryPath();
      fs.writeFileSync(devicesPath, '[{"id": "edge", "note": hunter2}]');
      expect(() => readExistingDevices(devicesPath)).toThrow(InventoryError);
      expect(() => readExistingDevices(devicesPath)).not.toThrow(/hunter2/);

      fs.writeFileSync(devicesPath, JSON.stringify([{ id: "edge", host: "192.168.2.1" }]));
      expect(() => readExistingDevices(devicesPath)).toThrow(/\[0\]\.username/);
    });

    it("upsertDeviceInventory refuses to replace an unusable file and leaves its bytes alone", () => {
      const devicesPath = inventoryPath();
      const broken = '[{"id": "edge-old", "host": "192.168.2.9",';
      fs.writeFileSync(devicesPath, broken);
      expect(() => upsertDeviceInventory(devicesPath, ROUTER)).toThrow(InventoryError);
      expect(fs.readFileSync(devicesPath, "utf8")).toBe(broken);
    });

    it("detectExistingConfig reports the problem instead of an empty inventory", () => {
      const devicesPath = inventoryPath();
      fs.writeFileSync(devicesPath, "{ not json");
      const state = detectExistingConfig(path.dirname(devicesPath));
      expect(state.exists).toBe(true);
      expect(state.existingDevices).toEqual([]);
      expect(state.inventoryProblem).toBeInstanceOf(InventoryError);
      expect(state.inventoryProblem?.path).toBe(devicesPath);

      fs.writeFileSync(devicesPath, JSON.stringify([ROUTER]));
      expect(detectExistingConfig(path.dirname(devicesPath)).inventoryProblem).toBeUndefined();
    });

    it("backupCorruptInventory moves the file aside without overwriting earlier backups", () => {
      const devicesPath = inventoryPath();
      const now = new Date("2026-12-01T14:15:00.123Z");

      fs.writeFileSync(devicesPath, "first broken");
      const first = backupCorruptInventory(devicesPath, now);
      expect(first).toBe(`${devicesPath}.corrupt-20261201T141500Z`);
      expect(fs.readdirSync(path.dirname(devicesPath))).not.toContain(path.basename(devicesPath));
      expect(fs.readFileSync(first, "utf8")).toBe("first broken");

      fs.writeFileSync(devicesPath, "second broken");
      const second = backupCorruptInventory(devicesPath, now);
      expect(second).toBe(`${devicesPath}.corrupt-20261201T141500Z-2`);
      expect(fs.readFileSync(first, "utf8")).toBe("first broken");
      expect(fs.readFileSync(second, "utf8")).toBe("second broken");
    });
  });
});
