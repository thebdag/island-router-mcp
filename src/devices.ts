/**
 * devices.ts — Shared Island Router device inventory loading.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";
import type { DeviceConfig } from "./islandSsh.js";
import { PathAccessError, resolveLocalPath } from "./safePath.js";

/** Default persistent configuration root created by the guided installer. */
export function getDefaultConfigRoot(): string {
  return path.join(os.homedir(), ".island-router");
}

/**
 * Load `.env` from cwd first, then the `.env` next to `ISLAND_DEVICE_INVENTORY` (when set),
 * then fall back to `~/.island-router/.env`.
 * Existing process environment variables and earlier files take precedence.
 */
export function loadDefaultEnv(): void {
  const cwdEnv = path.resolve(".env");
  if (fs.existsSync(cwdEnv)) {
    dotenv.config({ path: cwdEnv, quiet: true });
  }
  const homeEnv = path.join(getDefaultConfigRoot(), ".env");
  const inventory = process.env["ISLAND_DEVICE_INVENTORY"];
  if (inventory) {
    try {
      const invEnv = path.join(path.dirname(resolveLocalPath(inventory, "inventory path")), ".env");
      if (invEnv !== cwdEnv && invEnv !== homeEnv && fs.existsSync(invEnv)) {
        dotenv.config({ path: invEnv, quiet: true });
      }
    } catch (err) {
      if (!(err instanceof PathAccessError)) throw err;
    }
  }
  if (homeEnv !== cwdEnv && fs.existsSync(homeEnv)) {
    dotenv.config({ path: homeEnv, quiet: true });
  }
}

export function resolveInventoryPath(inventoryPath?: string): string {
  const explicit = inventoryPath ?? process.env["ISLAND_DEVICE_INVENTORY"];
  if (explicit) {
    const resolved = resolveLocalPath(explicit, "inventory path");
    if (!resolved.endsWith(".json")) {
      throw new PathAccessError("inventory path must be a .json file");
    }
    return resolved;
  }

  const cwdInventory = resolveLocalPath("devices.json", "inventory path");
  if (fs.existsSync(cwdInventory)) {
    return cwdInventory;
  }

  const homeInventory = path.join(getDefaultConfigRoot(), "devices.json");
  if (fs.existsSync(homeInventory)) {
    return resolveLocalPath(homeInventory, "inventory path");
  }

  return cwdInventory;
}

function readInventory(filePath: string): string {
  // filePath is already confined to the cwd or home directory.
  // nosec
  return fs.readFileSync(filePath, "utf8");
}

export function loadDevices(inventoryPath?: string): DeviceConfig[] {
  const path = resolveInventoryPath(inventoryPath);

  try {
    return JSON.parse(readInventory(path)) as DeviceConfig[];
  } catch (error) {
    if (error instanceof PathAccessError) throw error;
    return [
      {
        id: process.env["ISLAND_DEVICE_ID"] ?? "island-default",
        host: process.env["ROUTER_IP"] ?? process.env["ROUTER_HOST"] ?? "192.168.2.1", // NOSONAR
        port: Number.parseInt(process.env["ROUTER_PORT"] ?? "22", 10),
        username: process.env["ROUTER_USER"] ?? "admin",
        authMethod: "password" as const,
        description: "Default Island Router (from env)",
      },
    ];
  }
}

export function getDeviceOrThrow(devices: DeviceConfig[], deviceId: string): DeviceConfig {
  const dev = devices.find((d) => d.id === deviceId);
  if (!dev) {
    const available = devices.map((d) => d.id).join(", ") || "(none)";
    throw new Error(`Unknown device_id '${deviceId}'. Available: ${available}`);
  }
  return dev;
}

/** Resolve `--device` flag or fall back to first inventory entry. */
export function resolveDevice(
  devices: DeviceConfig[],
  deviceId?: string,
): DeviceConfig {
  if (deviceId) return getDeviceOrThrow(devices, deviceId);
  if (devices.length === 0) {
    throw new Error(
      "No devices configured. Create devices.json or set ROUTER_IP / ROUTER_PASS.",
    );
  }
  return devices[0]!;
}
