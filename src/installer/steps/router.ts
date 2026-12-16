/**
 * installer/steps/router.ts — Guided Island Router onboarding, input validation,
 * live SSH `show version` verification, and rate-limit recovery (REQ-009, REQ-010,
 * REQ-011, REQ-012, REQ-ERR-002).
 */

import { readLoginDevice } from "../../core/session.js";
import { validateIp, validateSafe } from "../../core/validate.js";
import { readRouterPassword } from "../../credentialStore.js";
import type { DeviceConfig, ReadOnlyLogin } from "../../islandSsh.js";
import type { VersionInfo } from "../../parsers/system.js";
import { PathAccessError, resolveLocalPath } from "../../safePath.js";
import { axiCommand } from "../axiCommand.js";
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

/** Pull the `SHA256:...` fingerprint out of an islandSsh host-key error message. */
export function extractHostKeyFingerprint(message: string): string | undefined {
  return /Received fingerprint: (SHA256:[A-Za-z0-9+/]+=*)/.exec(message)?.[1];
}

export function isAuthFailureMessage(message: string): boolean {
  return /auth|authentication|permission denied|publickey|password|rate.?limit/i.test(message);
}

export type SshFailureKind =
  | "host_key_unknown"
  | "host_key_mismatch"
  | "key_file_missing"
  | "key_encrypted"
  | "key_unreadable"
  | "key_rejected"
  | "auth"
  | "unreachable";

/** Island Router refuses new SSH logins for this long after a failed login. */
const LOGIN_COOLDOWN_MS = 60_000;

/**
 * Sort an SSH connection error into the cause the operator can act on. The patterns match
 * the real messages from `verifyHostKey` (src/islandSsh.ts), Node's file errors, and ssh2.
 */
export function classifySshFailure(
  message: string,
  authMethod: "password" | "key",
): SshFailureKind {
  if (/host key not found|host key verification failed/i.test(message)) return "host_key_unknown";
  if (/host key (?:fingerprint )?mismatch|@revoked/i.test(message)) return "host_key_mismatch";
  if (/ENOENT|no such file/i.test(message)) return "key_file_missing";
  if (/passphrase|encrypted private/i.test(message)) return "key_encrypted";
  if (/cannot parse privatekey|unsupported key format/i.test(message)) return "key_unreadable";
  if (isAuthFailureMessage(message)) return authMethod === "key" ? "key_rejected" : "auth";
  return "unreachable";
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
  // When Island Router last rejected a login; it ignores new logins for 60 s afterwards.
  let lastAuthFailureAt: number | undefined;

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
            hint: "Saved in your OS keychain (or a private 0600 .env if there is none)",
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

    // Keep a pinned host key fingerprint while the router address is unchanged.
    if (
      existingDevice?.hostKeyFingerprint &&
      existingDevice.host === host &&
      existingDevice.port === port
    ) {
      device.hostKeyFingerprint = existingDevice.hostKeyFingerprint;
    }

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
      if (lastAuthFailureAt !== undefined) {
        const remaining = LOGIN_COOLDOWN_MS - (deps.now().getTime() - lastAuthFailureAt);
        if (remaining > 0) {
          const wait = prompts.spinner();
          wait.start(`Waiting ${Math.ceil(remaining / 1000)} s for the router's login cooldown...`);
          await deps.sleep(remaining);
          wait.stop("Login cooldown finished", "pass");
        }
      }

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

        const kind = classifySshFailure(safeMessage, device.authMethod);
        const offeredFingerprint =
          kind === "host_key_unknown" ? extractHostKeyFingerprint(safeMessage) : undefined;
        let defaultAction: "retry" | "reenter" = "retry";
        if (kind === "auth" || kind === "key_rejected") {
          lastAuthFailureAt = deps.now().getTime();
        }

        switch (kind) {
          case "host_key_unknown":
            prompts.warn(
              `The router's SSH host key is not trusted on this computer yet.${offeredFingerprint ? ` If you are on your own network and this is your Island Router, choose "Trust this router's key" below.` : ""} Or, in another terminal, run \`ssh -p ${device.port} ${device.username}@${device.host}\`, check the fingerprint matches the one above, answer "yes", press Ctrl+C, then choose "Retry".`,
            );
            break;
          case "host_key_mismatch":
            prompts.warn(
              "The router's SSH host key changed since you last connected. This can mean someone is intercepting the connection. Do not continue unless you reset or replaced the router; the message above shows how to update known_hosts.",
            );
            defaultAction = "reenter";
            break;
          case "key_file_missing":
            prompts.warn(
              `No SSH key file at ${device.privateKeyPath}. Choose "Re-enter" and fix the path, or pick Password.`,
            );
            defaultAction = "reenter";
            break;
          case "key_encrypted":
            prompts.warn(
              'This SSH key has a passphrase. island-router-mcp cannot use passphrase-protected keys. Choose "Re-enter" and pick Password, or use a key without a passphrase.',
            );
            defaultAction = "reenter";
            defaultAuth = "password";
            break;
          case "key_unreadable":
            prompts.warn(
              "Could not read this SSH key (unsupported format). Use an OpenSSH or PEM private key, or choose Password.",
            );
            defaultAction = "reenter";
            break;
          case "key_rejected":
            prompts.warn(
              "The router rejected your SSH key. Usually this means the router does not have your public key yet. Choose \"Re-enter\" and pick Password instead (it is saved securely in your OS keychain). Island Router waits 60 seconds after a failed login before it accepts another.",
            );
            // Steer the re-entry form toward password login.
            defaultAuth = "password";
            defaultAction = "reenter";
            break;
          case "auth":
            prompts.warn(
              "Authentication failed. Island Router enforces a 60-second SSH rate-limit cooldown after failed logins. Also verify special characters (!, @, ^, &) in your password.",
            );
            defaultAction = "reenter";
            break;
          default:
            prompts.warn(
              `Could not reach ${device.host}:${device.port}. Verify the router IP, SSH port, and LAN reachability.`,
            );
        }

        let action: "retry" | "reenter" | "save_unverified" | "trust";
        while (true) {
          action = unwrapPrompt(
            prompts,
            await prompts.select<"retry" | "reenter" | "save_unverified" | "trust">({
              message: "How would you like to proceed?",
              initialValue: defaultAction,
              options: [
                ...(offeredFingerprint
                  ? [
                      {
                        value: "trust" as const,
                        label: "Trust this router's key and save it",
                        hint: offeredFingerprint,
                      },
                    ]
                  : []),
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
          if (action !== "trust" || !offeredFingerprint) {
            break;
          }
          const trusted = unwrapPrompt(
            prompts,
            await prompts.confirm({
              message: `Trust ${offeredFingerprint} for ${device.host}:${device.port}? Only say yes on your own network, for your own router. It is saved in devices.json, and any other key for this router will be refused.`,
              initialValue: false,
            }),
          );
          if (trusted) {
            break;
          }
        }

        if (action === "trust" && offeredFingerprint) {
          device.hostKeyFingerprint = offeredFingerprint;
          prompts.info(`Pinned ${offeredFingerprint} for ${device.host}:${device.port}. Retrying...`);
          continue;
        }
        if (action === "retry") {
          continue;
        }
        if (action === "reenter") {
          break;
        }

        prompts.warn(
          `Saving router configuration without live SSH verification. Test later with \`${axiCommand(deps.serverEntrypoint, "status")}\`.`,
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

export interface ReadLoginStepResult {
  login: ReadOnlyLogin;
  password: string;
}

const READ_LOGIN_DEFAULT_USER = "user";

/**
 * Optionally add the router's read-only login (Island's `user` account) for reads.
 * Reads then run as an account that cannot change the router; writes keep the admin login.
 * Returns undefined when the operator skips it (reads stay on the admin login).
 */
export async function runReadLoginStep(
  deps: InstallerDeps,
  device: DeviceConfig,
  existing?: ReadOnlyLogin,
): Promise<ReadLoginStepResult | undefined> {
  const { prompts, router } = deps;
  const wanted = unwrapPrompt(
    prompts,
    await prompts.confirm({
      message:
        "Use the router's read-only login for reads? Recommended: AI reads then run as an account that cannot change the router. Island's read-only account is 'user'; set its password first as admin with: password user <new-password>",
      initialValue: existing !== undefined,
    }),
  );
  if (!wanted) return undefined;

  let defaultUser = existing?.username ?? READ_LOGIN_DEFAULT_USER;
  let lastAuthFailureAt: number | undefined;

  while (true) {
    const username = unwrapPrompt(
      prompts,
      await prompts.text({
        message: "Read-only SSH username",
        placeholder: defaultUser,
        defaultValue: defaultUser,
        initialValue: defaultUser,
        validate: validateUsernameInput,
      }),
    ).trim();
    defaultUser = username;

    const saved = existing ? (await readRouterPassword(deps.secrets, device.id, "read")).password : undefined;
    const entered = unwrapPrompt(
      prompts,
      await prompts.password({
        message: saved
          ? "Read-only login password (input hidden; leave blank to keep the saved one)"
          : "Read-only login password (input hidden)",
        validate: (val) => (val.length === 0 && !saved ? "Password cannot be empty" : undefined),
      }),
    );
    const password = entered.length > 0 ? entered : (saved ?? "");
    const login: ReadOnlyLogin = { username, authMethod: "password" };
    const readDevice = readLoginDevice({ ...device, readOnlyLogin: login });

    while (true) {
      if (lastAuthFailureAt !== undefined) {
        const remaining = LOGIN_COOLDOWN_MS - (deps.now().getTime() - lastAuthFailureAt);
        if (remaining > 0) {
          const wait = prompts.spinner();
          wait.start(`Waiting ${Math.ceil(remaining / 1000)} s for the router's login cooldown...`);
          await deps.sleep(remaining);
          wait.stop("Login cooldown finished", "pass");
        }
      }

      const spin = prompts.spinner();
      spin.start(`Checking the read-only login '${username}' (show version)...`);
      try {
        await router.testConnection(readDevice, password);
        spin.stop(`Read-only login '${username}' works`, "pass");
        return { login, password };
      } catch (err) {
        const safeMessage = redactSecrets(err instanceof Error ? err.message : String(err), [password]);
        spin.stop(`Read-only login check failed: ${safeMessage}`, "fail");
        const authFailed = classifySshFailure(safeMessage, "password") === "auth";
        if (authFailed) {
          lastAuthFailureAt = deps.now().getTime();
          prompts.warn(
            `The router refused '${username}'. Check its password was set as admin (password user <new-password>). Island Router waits 60 seconds after a failed login.`,
          );
        }
        const action = unwrapPrompt(
          prompts,
          await prompts.select<"retry" | "reenter" | "skip">({
            message: "How would you like to proceed?",
            initialValue: authFailed ? "reenter" : "retry",
            options: [
              { value: "retry", label: "Retry" },
              { value: "reenter", label: "Re-enter the read-only username or password" },
              { value: "skip", label: "Skip", hint: "Reads keep using the admin login" },
            ],
          }),
        );
        if (action === "skip") return undefined;
        if (action === "reenter") break;
      }
    }
  }
}
