import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getDefaultConfigRoot,
  getDeviceOrThrow,
  loadDefaultEnv,
  loadDevices,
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
