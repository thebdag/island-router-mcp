/**
 * installer/steps/credentials.ts — Moves the router SSH password into the OS
 * keychain, with the private 0600 `.env` as fallback when no keychain exists.
 */

import fs from "node:fs";
import dotenv from "dotenv";
import {
  deleteRouterPassword,
  saveRouterPassword,
  type PasswordSaveResult,
  type RouterLoginRole,
  type SecretStore,
} from "../../credentialStore.js";
import type { DeviceConfig } from "../../islandSsh.js";
import { resolveLocalPath } from "../../safePath.js";
import { upsertEnvFile } from "./storage.js";

/** Device id the server falls back to when there is no devices.json. */
const ENV_FALLBACK_DEVICE_ID = "island-default";

/** Parse `<configRoot>/.env` the same way the server loads it at startup. */
export function readEnvFile(envPath: string): Record<string, string> {
  const safePath = resolveLocalPath(envPath, ".env path");
  if (!fs.existsSync(safePath)) {
    return {};
  }
  return dotenv.parse(fs.readFileSync(safePath, "utf8"));
}

/**
 * Device ids that currently log in with ROUTER_PASS from `.env`: every
 * password-auth device in the inventory, or the env fallback device.
 */
export function passwordDeviceIds(
  devices: DeviceConfig[],
  envValues: Record<string, string>,
): string[] {
  const ids = devices.filter((d) => d.authMethod === "password").map((d) => d.id);
  if (ids.length > 0) {
    return [...new Set(ids)];
  }
  if (devices.length > 0) {
    return [];
  }
  return [envValues["ISLAND_DEVICE_ID"] || ENV_FALLBACK_DEVICE_ID];
}

export type EnvPasswordMigration =
  | { status: "none" }
  | { status: "moved"; label: string; deviceIds: string[] }
  | { status: "kept"; reason: string };

/**
 * If `.env` still holds ROUTER_PASS in plain text, copy it into the keychain
 * for each device that uses it, then delete it from `.env`. The `.env` copy is
 * only removed after every keychain write reads back correctly.
 */
export async function migrateEnvPassword(
  store: SecretStore | undefined,
  envPath: string,
  devices: DeviceConfig[],
  platform: NodeJS.Platform,
): Promise<EnvPasswordMigration> {
  const envValues = readEnvFile(envPath);
  const password = envValues["ROUTER_PASS"];
  if (!password) {
    return { status: "none" };
  }
  if (!store) {
    return { status: "kept", reason: "OS keychain turned off" };
  }

  const deviceIds = passwordDeviceIds(devices, envValues);
  if (deviceIds.length === 0) {
    return { status: "none" };
  }

  for (const id of deviceIds) {
    const result = await saveRouterPassword(store, id, password);
    if (result.location !== "keychain") {
      return { status: "kept", reason: result.reason };
    }
  }

  upsertEnvFile(envPath, { ROUTER_PASS: null }, platform);
  return { status: "moved", label: store.label, deviceIds };
}

/**
 * Save a newly entered router password. Returns where it went and the
 * ROUTER_PASS value to write to `.env` (`null` removes the line).
 */
export async function storeRouterPassword(
  store: SecretStore | undefined,
  deviceId: string,
  password: string,
  role: RouterLoginRole = "admin",
): Promise<{ result: PasswordSaveResult; envValue: string | null }> {
  const result = await saveRouterPassword(store, deviceId, password, role);
  return { result, envValue: result.location === "keychain" ? null : password };
}

/**
 * Remove keychain entries for the given devices (used by Fresh reset, rename and key auth).
 * Removes the admin and read-only login passwords unless `roles` narrows it.
 */
export async function forgetRouterPasswords(
  store: SecretStore | undefined,
  deviceIds: Iterable<string>,
  roles: readonly RouterLoginRole[] = ["admin", "read"],
): Promise<void> {
  for (const id of new Set(deviceIds)) {
    for (const role of roles) {
      await deleteRouterPassword(store, id, role);
    }
  }
}
