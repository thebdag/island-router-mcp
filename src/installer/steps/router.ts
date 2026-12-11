/**
 * installer/steps/router.ts — Guided Island Router onboarding, input validation,
 * live SSH `show version` verification, and rate-limit recovery (REQ-009, REQ-010,
 * REQ-011, REQ-012, REQ-ERR-002).
 */

import { validateIp, validateSafe } from "../../core/validate.js";
import { readRouterPassword } from "../../credentialStore.js";
import type { DeviceConfig } from "../../islandSsh.js";
import type { VersionInfo } from "../../parsers/system.js";
import { PathAccessError, resolveLocalPath } from "../../safePath.js";
import { unwrapPrompt, type InstallerDeps } from "../prompts.js";

export interface RouterStepResult {
  device: DeviceConfig;
  password?: string;
  verified: boolean;
  versionInfo?: VersionInfo;
}

const DEVICE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const HOSTNAME_RE =
  /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
const USERNAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;

export function validateDeviceIdInput(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return "Router name is required (any label, e.g. island-edge-1)";
  }
  try {
    validateSafe(trimmed, "device ID");
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  if (!DEVICE_ID_RE.test(trimmed)) {
    return "Router name may only contain letters, digits, '.', '_' and '-'";
  }
  return undefined;
}

export function validateRouterHostInput(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return "Router IP address or hostname is required";
  }
  try {
    validateSafe(trimmed, "router host");
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }

  // Dotted numeric input must pass strict IPv4 octet validation (0–255)
  if (/^\d+(?:\.\d+)*$/.test(trimmed)) {
    try {
      validateIp(trimmed);
      return undefined;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  if (!HOSTNAME_RE.test(trimmed)) {
    return `Invalid host or IP address: '${trimmed}'`;
  }
  return undefined;
}

export function validatePortInput(value: string): string | undefined {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    return "SSH port must be an integer between 1 and 65535";
  }
  const port = Number.parseInt(trimmed, 10);
  if (port < 1 || port > 65535) {
    return `Invalid SSH port '${trimmed}' — must be between 1 and 65535`;
  }
  return undefined;
}

export function validateUsernameInput(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return "SSH username is required (default: admin)";
  }
  try {
    validateSafe(trimmed, "username");
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  if (!USERNAME_RE.test(trimmed)) {
    return "Username contains unsupported characters";
  }
  return undefined;
}

export function validatePrivateKeyPathInput(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return "SSH private key path is required when using key authentication";
  }
  try {
    resolveLocalPath(trimmed, "privateKeyPath");
    return undefined;
  } catch (err) {
    if (err instanceof PathAccessError) {
      return err.message;
    }
    return err instanceof Error ? err.message : String(err);
  }
}

/** Scrub any known secret value from an error string before showing it to the user (REQ-012). */
export function redactSecrets(text: string, secrets: Array<string | undefined>): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

export function isAuthFailureMessage(message: string): boolean {
  return /auth|authentication|permission denied|publickey|password|rate.?limit/i.test(message);
}

/** Run the interactive router credential entry and live SSH verification step. */
export async function runRouterStep(
  deps: InstallerDeps,
  existingDevice?: DeviceConfig,
): Promise<RouterStepResult> {
  const { prompts, router } = deps;

  let defaultId = existingDevice?.id ?? "island-edge-1";
  let defaultHost = existingDevice?.host ?? "192.168.2.1"; // NOSONAR — Island Router factory default LAN gateway
  let defaultPort = String(existingDevice?.port ?? 22);
  let defaultUser = existingDevice?.username ?? "admin";
  let defaultAuth: "password" | "key" = existingDevice?.authMethod ?? "password";
  let defaultKeyPath = existingDevice?.privateKeyPath ?? "~/.ssh/id_ed25519";
  let defaultDescription = existingDevice?.description ?? "Primary Island Router";

  while (true) {
    const id = unwrapPrompt(
      prompts,
      await prompts.text({
        message: "Name for this router (your own label, not a serial number; press Enter to keep the default)",
        placeholder: defaultId,
        defaultValue: defaultId,
        initialValue: defaultId,
        validate: validateDeviceIdInput,
      }),
    ).trim();

    const host = unwrapPrompt(
      prompts,
      await prompts.text({
        message: "Island Router IP address or hostname",
        placeholder: defaultHost,
        defaultValue: defaultHost,
        initialValue: defaultHost,
        validate: validateRouterHostInput,
      }),
    ).trim();

    const portRaw = unwrapPrompt(
      prompts,
      await prompts.text({
        message: "SSH port",
        placeholder: defaultPort,
        defaultValue: defaultPort,
        initialValue: defaultPort,
        validate: validatePortInput,
      }),
    ).trim();
    const port = Number.parseInt(portRaw, 10);

    const username = unwrapPrompt(
      prompts,
      await prompts.text({
        message: "SSH username",
        placeholder: defaultUser,
        defaultValue: defaultUser,
        initialValue: defaultUser,
        validate: validateUsernameInput,
      }),
    ).trim();

    const authMethod = unwrapPrompt(
      prompts,
      await prompts.select<"password" | "key">({
        message: "SSH authentication method",
        initialValue: defaultAuth,
        options: [
          {
            value: "password",
            label: "Password",
            hint: "Stored safely single-quoted in 0600 .env",
          },
          {
            value: "key",
            label: "SSH private key",
            hint: "Path inside your home or working directory",
          },
        ],
      }),
    );

    let password: string | undefined;
    let privateKeyPath: string | undefined;

    if (authMethod === "password") {
      // Offer to reuse a password already saved in the OS keychain for this router.
      const saved = (await readRouterPassword(deps.secrets, id)).password;
      const entered = unwrapPrompt(
        prompts,
        await prompts.password({
          message: saved
            ? "Router SSH password (input hidden; leave blank to keep the saved one)"
            : "Router SSH password (input hidden)",
          validate: (val) =>
            val.length === 0 && !saved ? "Password cannot be empty" : undefined,
        }),
      );
      password = entered.length > 0 ? entered : saved;
    } else {
      const rawKeyPath = unwrapPrompt(
        prompts,
        await prompts.text({
          message: "Path to SSH private key",
          placeholder: defaultKeyPath,
          defaultValue: defaultKeyPath,
          initialValue: defaultKeyPath,
          validate: validatePrivateKeyPathInput,
        }),
      ).trim();
      privateKeyPath = resolveLocalPath(rawKeyPath, "privateKeyPath");
    }

    const description = unwrapPrompt(
      prompts,
      await prompts.text({
        message: "Short description (optional)",
        placeholder: defaultDescription,
        defaultValue: defaultDescription,
        initialValue: defaultDescription,
      }),
    ).trim();

    const device: DeviceConfig = {
      id,
      host,
      port,
      username,
      authMethod,
      ...(privateKeyPath ? { privateKeyPath } : {}),
      ...(description ? { description } : {}),
    };

    // Remember answers if operator chooses re-enter
    defaultId = id;
    defaultHost = host;
    defaultPort = String(port);
    defaultUser = username;
    defaultAuth = authMethod;
    if (privateKeyPath) defaultKeyPath = privateKeyPath;
    defaultDescription = description || defaultDescription;

    // Live SSH connectivity check loop (retry / re-enter / save unverified)
    while (true) {
      const spin = prompts.spinner();
      spin.start(`Connecting to ${device.host}:${device.port} via SSH (show version)...`);

      try {
        const versionInfo = await router.testConnection(device, password);
        const identity = [
          versionInfo.hostname || device.id,
          versionInfo.firmware ? `firmware ${versionInfo.firmware}` : "firmware detected",
        ].join(" — ");
        spin.stop(`Connected to ${identity}`, "pass");

        return {
          device,
          password,
          verified: true,
          versionInfo,
        };
      } catch (err) {
        const rawMessage = err instanceof Error ? err.message : String(err);
        const safeMessage = redactSecrets(rawMessage, [password]);
        spin.stop(`SSH connection check failed: ${safeMessage}`, "fail");

        const authFailed = isAuthFailureMessage(safeMessage);
        const keyRejected = authFailed && device.authMethod === "key";
        if (keyRejected) {
          prompts.warn(
            "The router rejected your SSH key. Usually this means the router does not have your public key yet. Choose \"Re-enter\" and pick Password instead (it is saved securely in your OS keychain). Island Router waits 60 seconds after a failed login before it accepts another.",
          );
          // Steer the re-entry form toward password login.
          defaultAuth = "password";
        } else if (authFailed) {
          prompts.warn(
            "Authentication failed. Island Router enforces a 60-second SSH rate-limit cooldown after failed logins. Also verify special characters (!, @, ^, &) in your password.",
          );
        } else {
          prompts.warn(
            `Could not reach ${device.host}:${device.port}. Verify the router IP, SSH port, and LAN reachability.`,
          );
        }

        const action = unwrapPrompt(
          prompts,
          await prompts.select<"retry" | "reenter" | "save_unverified">({
            message: "How would you like to proceed?",
            initialValue: keyRejected ? "reenter" : "retry",
            options: [
              { value: "retry", label: "Retry SSH connection" },
              { value: "reenter", label: "Re-enter router host or credentials" },
              {
                value: "save_unverified",
                label: "Save anyway (unverified)",
                hint: "Writes config now so you can connect later",
              },
            ],
          }),
        );

        if (action === "retry") {
          continue;
        }
        if (action === "reenter") {
          break;
        }

        prompts.warn(
          "Saving router configuration without live SSH verification. Test later with `island-axi status`.",
        );
        return {
          device,
          password,
          verified: false,
        };
      }
    }
  }
}
