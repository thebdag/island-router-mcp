import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createInventoryLoader,
  defaultDeviceFromEnv,
  DeviceInventorySchema,
  getDefaultConfigRoot,
  getDeviceOrThrow,
  InventoryError,
  loadDefaultEnv,
  loadDevices,
  parseDeviceInventory,
  resolveDevice,
  resolveInventoryPath,
} from "../src/devices.js";
import { PathAccessError } from "../src/safePath.js";

const TMP_INV = path.join(process.cwd(), ".tmp-test-devices.json");

afterEach(() => {
  fs.rmSync(TMP_INV, { force: true });
  delete process.env["ISLAND_DEVICE_INVENTORY"];
});

describe("devices inventory helpers", () => {
  it("resolves default config root and loads default env safely", () => {
    expect(getDefaultConfigRoot()).toContain(".island-router");
    expect(() => loadDefaultEnv()).not.toThrow();
  });

  it("loads the .env next to ISLAND_DEVICE_INVENTORY for a custom config directory", () => {
    const origHome = process.env["HOME"];
    const origPass = process.env["ROUTER_PASS"];
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "island-devices-env-"));
    try {
      process.env["HOME"] = tmpHome;
      // A developer checkout may have its own .env in the cwd, which wins over the inventory .env.
      vi.spyOn(process, "cwd").mockReturnValue(tmpHome);
      delete process.env["ROUTER_PASS"];
      const custom = path.join(tmpHome, "custom");
      fs.mkdirSync(custom, { recursive: true });
      fs.writeFileSync(path.join(custom, ".env"), "ROUTER_PASS=x\n");
      process.env["ISLAND_DEVICE_INVENTORY"] = path.join(custom, "devices.json");

      loadDefaultEnv();
      expect(process.env["ROUTER_PASS"]).toBe("x");
    } finally {
      vi.restoreAllMocks();
      if (origHome === undefined) delete process.env["HOME"];
      else process.env["HOME"] = origHome;
      if (origPass === undefined) delete process.env["ROUTER_PASS"];
      else process.env["ROUTER_PASS"] = origPass;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("rejects non-json inventory paths and loads valid json inventory", () => {
    expect(() => resolveInventoryPath("not-json.txt")).toThrow(PathAccessError);

    const sample = [
      {
        id: "lab-1",
        host: "192.0.2.1",
        port: 22,
        username: "admin",
        authMethod: "password",
      },
    ];
    fs.writeFileSync(TMP_INV, JSON.stringify(sample), "utf8");

    expect(resolveInventoryPath(".tmp-test-devices.json")).toBe(TMP_INV);
    expect(loadDevices(".tmp-test-devices.json")).toEqual(sample);
  });

  it("falls back to env-based device when inventory file is absent", () => {
    const devices = loadDevices(".nonexistent-test-devices.json");
    expect(devices).toHaveLength(1);
    expect(devices[0]?.authMethod).toBe("password");
  });

  it("resolves devices by id or default first device and throws on missing/empty", () => {
    const devs = [
      { id: "a", host: "192.0.2.1", port: 22, username: "admin", authMethod: "password" as const },
      { id: "b", host: "192.0.2.2", port: 22, username: "admin", authMethod: "password" as const },
    ];
    expect(getDeviceOrThrow(devs, "b").host).toBe("192.0.2.2");
    expect(() => getDeviceOrThrow(devs, "c")).toThrow("Unknown device_id 'c'");
    expect(() => getDeviceOrThrow([], "c")).toThrow("(none)");

    expect(resolveDevice(devs).id).toBe("a");
    expect(resolveDevice(devs, "b").id).toBe("b");
    expect(() => resolveDevice([])).toThrow("No devices configured");
  });
});

const VALID_DEVICE = {
  id: "lab-1",
  host: "192.0.2.1",
  port: 22,
  username: "admin",
  authMethod: "password",
};

function writeInventory(content: unknown): void {
  fs.writeFileSync(TMP_INV, typeof content === "string" ? content : JSON.stringify(content), "utf8");
}

function inventoryError(fn: () => unknown): InventoryError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(InventoryError);
    return err as InventoryError;
  }
  throw new Error("expected InventoryError");
}

describe("read-only login settings", () => {
  const base = { id: "r1", host: "192.0.2.1", port: 22, username: "admin", authMethod: "password" };

  it("accepts readOnlyLogin with defaults and rejects bad shapes", () => {
    const [dev] = DeviceInventorySchema.parse([{ ...base, readOnlyLogin: {} }]);
    expect(dev?.readOnlyLogin).toEqual({ username: "user", authMethod: "password" });
    expect(DeviceInventorySchema.safeParse([{ ...base, readOnlyLogin: "user" }]).success).toBe(false);
    expect(DeviceInventorySchema.safeParse([{ ...base, readOnlyLogin: { username: "a b" } }]).success).toBe(
      false,
    );
    expect(DeviceInventorySchema.parse([base])[0]?.readOnlyLogin).toBeUndefined();
  });

  it("turns on the read-only login for the env device only when asked", () => {
    expect(defaultDeviceFromEnv({}).readOnlyLogin).toBeUndefined();
    expect(defaultDeviceFromEnv({ ROUTER_READ_PASS: "x" }).readOnlyLogin).toEqual({
      username: "user",
      authMethod: "password",
    });
    expect(defaultDeviceFromEnv({ ROUTER_READ_USER: "viewer" }).readOnlyLogin?.username).toBe("viewer");
  });
});

describe("strict inventory validation", () => {
  it("falls back to the env device only when the file does not exist", () => {
    const origIp = process.env["ROUTER_IP"];
    process.env["ROUTER_IP"] = "198.51.100.7";
    try {
      const devices = loadDevices(".nonexistent-test-devices.json");
      expect(devices).toEqual([
        expect.objectContaining({ host: "198.51.100.7", authMethod: "password", port: 22 }),
      ]);
    } finally {
      if (origIp === undefined) delete process.env["ROUTER_IP"];
      else process.env["ROUTER_IP"] = origIp;
    }
  });

  it("throws on malformed JSON instead of silently targeting the default router", () => {
    writeInventory('[{"id": "lab-1",}]');
    const err = inventoryError(() => loadDevices(".tmp-test-devices.json"));
    expect(err.path).toBe(TMP_INV);
    expect(err.message).toContain(TMP_INV);
    expect(err.message).toMatch(/invalid JSON at line 1, column \d+/);
    expect(err.message).not.toContain("192.168.2.1");
  });

  it("never quotes file content (possible secrets) in JSON errors", () => {
    writeInventory('{"id": hunter2-secret}');
    const err = inventoryError(() => loadDevices(".tmp-test-devices.json"));
    expect(err.message).not.toContain("hunter2");
  });

  it("reports every schema issue with its path", () => {
    writeInventory([
      { ...VALID_DEVICE, port: 70000, authMethod: "telnet" },
      { id: "", host: "bad host", username: "admin", authMethod: "key" },
      { ...VALID_DEVICE, id: "lab-2", port: "22" },
    ]);
    const err = inventoryError(() => loadDevices(".tmp-test-devices.json"));
    expect(err.issues).toEqual(
      expect.arrayContaining([
        "[0].port: must be between 1 and 65535",
        '[0].authMethod: must be "password" or "key"',
        "[1].id: must be a non-empty string",
        "[1].host: must not contain spaces or control characters",
        "[2].port: must be a number",
      ]),
    );
  });

  it("rejects a non-array inventory and missing required fields", () => {
    writeInventory({ devices: [] });
    expect(inventoryError(() => loadDevices(".tmp-test-devices.json")).issues).toEqual([
      "(root): must be a JSON array of device objects",
    ]);

    writeInventory([{ id: "x", host: "192.0.2.1" }]);
    const issues = inventoryError(() => loadDevices(".tmp-test-devices.json")).issues.join("\n");
    expect(issues).toContain("[0].username");
    expect(issues).toContain("[0].authMethod");
  });

  it("rejects duplicate ids, even next to other invalid entries", () => {
    writeInventory([VALID_DEVICE, { ...VALID_DEVICE, host: "192.0.2.2" }]);
    expect(inventoryError(() => loadDevices(".tmp-test-devices.json")).issues).toEqual([
      "[1].id: duplicate id 'lab-1' (also used by entry 0)",
    ]);

    writeInventory([{ ...VALID_DEVICE, port: 0 }, { ...VALID_DEVICE, id: " lab-1 " }]);
    expect(inventoryError(() => loadDevices(".tmp-test-devices.json")).issues).toContain(
      "[1].id: duplicate id 'lab-1' (also used by entry 0)",
    );
  });

  it("accepts a valid inventory, defaults the port, and keeps optional fields", () => {
    const keyDevice = {
      id: "edge-2",
      host: "router.lan",
      username: "ops",
      authMethod: "key",
      privateKeyPath: "~/.ssh/id_ed25519",
      hostKeyFingerprint: "SHA256:abc",
      description: "Edge",
      unknownField: "ignored",
    };
    writeInventory([VALID_DEVICE, keyDevice]);
    const devices = loadDevices(".tmp-test-devices.json");
    expect(devices[0]).toEqual(VALID_DEVICE);
    expect(devices[1]).toEqual({
      id: "edge-2",
      host: "router.lan",
      port: 22,
      username: "ops",
      authMethod: "key",
      privateKeyPath: "~/.ssh/id_ed25519",
      hostKeyFingerprint: "SHA256:abc",
      description: "Edge",
    });
    expect(DeviceInventorySchema.safeParse([]).success).toBe(true);
    expect(parseDeviceInventory("[]", "x.json")).toEqual([]);
  });
});

describe("inventory reload on change", () => {
  it("reloads only when devices.json changes", () => {
    writeInventory([VALID_DEVICE]);
    const readSpy = vi.spyOn(fs, "readFileSync");
    try {
      const load = createInventoryLoader(".tmp-test-devices.json");
      expect(load().map((d) => d.id)).toEqual(["lab-1"]);
      expect(load.lastPath).toBe(TMP_INV);
      expect(load.usingEnvFallback).toBe(false);
      const readsAfterFirst = readSpy.mock.calls.length;
      expect(readsAfterFirst).toBeGreaterThan(0);
      load();
      expect(readSpy.mock.calls).toHaveLength(readsAfterFirst);

      writeInventory([VALID_DEVICE, { ...VALID_DEVICE, id: "lab-2", host: "192.0.2.2" }]);
      const later = new Date(Date.now() + 5_000);
      fs.utimesSync(TMP_INV, later, later);
      expect(load().map((d) => d.id)).toEqual(["lab-1", "lab-2"]);
    } finally {
      readSpy.mockRestore();
    }
  });

  it("throws on a broken edit, then recovers once the file is fixed", () => {
    writeInventory([VALID_DEVICE]);
    const load = createInventoryLoader(".tmp-test-devices.json");
    expect(load()).toHaveLength(1);

    writeInventory("[{ broken");
    fs.utimesSync(TMP_INV, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
    expect(() => load()).toThrow(InventoryError);
    expect(() => load()).toThrow(InventoryError);

    writeInventory([{ ...VALID_DEVICE, id: "fixed" }]);
    fs.utimesSync(TMP_INV, new Date(Date.now() + 10_000), new Date(Date.now() + 10_000));
    expect(load().map((d) => d.id)).toEqual(["fixed"]);
  });

  it("switches between the env fallback and the file as it appears and disappears", () => {
    const load = createInventoryLoader(".tmp-test-devices.json");
    expect(load()).toHaveLength(1);
    expect(load.usingEnvFallback).toBe(true);

    writeInventory([VALID_DEVICE, { ...VALID_DEVICE, id: "lab-2" }]);
    expect(load().map((d) => d.id)).toEqual(["lab-1", "lab-2"]);
    expect(load.usingEnvFallback).toBe(false);

    fs.rmSync(TMP_INV);
    expect(load()[0]?.description).toContain("from env");
    expect(load.usingEnvFallback).toBe(true);
  });
});

describe("island-axi inventory errors", () => {
  it("loads lazily and reports a broken inventory as CONFIG_ERROR", async () => {
    const { createContext } = await import("../src/cli/session.js");
    writeInventory("not json");
    process.env["ISLAND_DEVICE_INVENTORY"] = TMP_INV;
    const context = createContext();
    let caught: unknown;
    try {
      void context.devices;
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({ code: "CONFIG_ERROR" });
    expect(String((caught as Error).message)).toContain(TMP_INV);
  });
});
