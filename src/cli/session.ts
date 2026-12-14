/**
 * AXI CLI session helpers — device resolution + AxiError wrapping around core SSH.
 */

import { AxiError } from "axi-sdk-js";
import type { DeviceConfig, ShellSession } from "../islandSsh.js";
import { InventoryError, loadDevices, resolveDevice } from "../devices.js";
import { PathAccessError } from "../safePath.js";
import { withSession as coreWithSession } from "../core/session.js";
import { CliCommandError, VlanPartialFailureError } from "../core/cliErrors.js";
import { RouterReadError } from "../core/reads.js";
import { RouterBusyError } from "../core/routerLock.js";
import { assertKnownFlags, flagString, parseFlags, type ParsedArgs } from "./args.js";

export interface CliContext {
  devices: DeviceConfig[];
}

/** Load devices.json, mapping a broken inventory to a CONFIG_ERROR. */
export function loadDevicesForCli(): DeviceConfig[] {
  try {
    return loadDevices();
  } catch (err) {
    if (err instanceof InventoryError || err instanceof PathAccessError) {
      throw new AxiError(err.message, "CONFIG_ERROR", [
        "Fix devices.json (see devices.example.json), or remove it to use ROUTER_IP / ROUTER_USER",
        "Re-run `npx island-router-mcp` to rewrite it",
      ]);
    }
    throw err;
  }
}

/** Inventory loads on first use, so commands that need no devices still run with a broken file. */
export function createContext(): CliContext {
  let devices: DeviceConfig[] | undefined;
  return {
    get devices(): DeviceConfig[] {
      devices ??= loadDevicesForCli();
      return devices;
    },
  };
}

export async function withSession<T>(
  device: DeviceConfig,
  fn: (session: ShellSession) => Promise<T>,
): Promise<T> {
  try {
    return await coreWithSession(device, fn);
  } catch (err) {
    if (err instanceof AxiError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    if (/SSH|password|ROUTER_|auth|ECONNREFUSED|timed out/i.test(message)) {
      throw new AxiError(
        `SSH failed for device '${device.id}' (${device.host}): ${message}`,
        "CONNECTION_ERROR",
        [
          "Set ROUTER_PASS or ROUTER_KEY, or configure devices.json",
          "Run `island-axi devices` to list configured devices",
        ],
      );
    }
    throw new AxiError(message, "ERROR");
  }
}

export function parseDeviceArgs(
  args: string[],
  knownFlags: string[],
  command: string,
): { parsed: ParsedArgs; deviceId?: string } {
  const parsed = parseFlags(args);
  assertKnownFlags(parsed.flags, knownFlags, command);
  return {
    parsed,
    deviceId: flagString(parsed.flags, "device"),
  };
}

export function deviceFromContext(
  context: CliContext | undefined,
  deviceId?: string,
): DeviceConfig {
  const devices = context?.devices ?? loadDevicesForCli();
  try {
    return resolveDevice(devices, deviceId);
  } catch (err) {
    throw new AxiError(
      err instanceof Error ? err.message : String(err),
      "VALIDATION_ERROR",
      ["Run `island-axi devices` to list device ids"],
    );
  }
}

/** Map core Error → AxiError for CLI presentation. */
export async function callCore<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AxiError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof RouterBusyError) {
      throw new AxiError(message, "ROUTER_BUSY", [
        "Another Island Router program (MCP server, island-axi, agent, or setup) is using this router",
        "Retry when it finishes; nothing was sent to the router",
      ]);
    }
    if (err instanceof CliCommandError || err instanceof VlanPartialFailureError) {
      throw new AxiError(message, "ROUTER_REJECTED", [
        "Nothing was saved with write memory; check the values and retry",
        "Run `island-axi config-diff` to see unsaved running-config changes",
      ]);
    }
    if (err instanceof RouterReadError) {
      throw new AxiError(
        message,
        "ROUTER_REJECTED",
        err.readOnlyLogin
          ? ["This device reads with its read-only login", "Remove readOnlyLogin from devices.json to read as admin"]
          : ["Check the command and retry"],
      );
    }
    let code = "ERROR";
    if (/Invalid |required|not allowed/i.test(message)) {
      code = "VALIDATION_ERROR";
    } else if (/SSH|password|ROUTER_|auth|ECONNREFUSED|timed out/i.test(message)) {
      code = "CONNECTION_ERROR";
    }
    throw new AxiError(message, code);
  }
}
