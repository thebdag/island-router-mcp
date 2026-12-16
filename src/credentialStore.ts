/**
 * credentialStore.ts — Keeps the router SSH password in the OS keychain
 * (macOS Keychain, Windows Credential Manager, Linux Secret Service).
 *
 * Every helper fails soft: when no keychain is available (headless Linux, WSL,
 * Docker) or it is disabled with ISLAND_KEYCHAIN=off, callers fall back to
 * ROUTER_PASS in the private 0600 `.env`.
 */

/** Service name that groups this project's entries in the OS keychain. */
export const KEYCHAIN_SERVICE = "island-router-mcp";

/** Set to `off` to skip the OS keychain and keep ROUTER_PASS in `.env`. */
export const KEYCHAIN_TOGGLE_ENV = "ISLAND_KEYCHAIN";

/** Minimal secret storage contract so tests can inject an in-memory store. */
export interface SecretStore {
  /** Human-readable name of the backing store, e.g. "macOS Keychain". */
  readonly label: string;
  get(account: string): Promise<string | undefined>;
  set(account: string, secret: string): Promise<void>;
  delete(account: string): Promise<void>;
}

export type PasswordSaveResult =
  | { location: "keychain"; label: string }
  | { location: "env"; reason: string };

export interface PasswordReadResult {
  password?: string;
  /** Set when the keychain exists but could not be read (e.g. locked). */
  error?: string;
}

/** Which router login a saved password belongs to: the admin login or the read-only one. */
export type RouterLoginRole = "admin" | "read";

/** Device ids whose plain admin account could be taken for another device's read-only one. */
const AMBIGUOUS_ID_RE = /:read(?::admin)*$/i;

/**
 * Keychain account name for one router login's SSH password, different for every login:
 * `router:<id>` (admin) and `router:<id>:read`. The admin account of an id that itself ends
 * in `:read` gets `:admin` added, so it is not the read-only account of the id before it.
 */
export function routerPasswordAccount(deviceId: string, role: RouterLoginRole = "admin"): string {
  if (role === "read") return `router:${deviceId}:read`;
  return AMBIGUOUS_ID_RE.test(deviceId) ? `router:${deviceId}:admin` : `router:${deviceId}`;
}

export function keychainLabel(platform: NodeJS.Platform): string {
  switch (platform) {
    case "darwin":
      return "macOS Keychain";
    case "win32":
      return "Windows Credential Manager";
    default:
      return "Secret Service keyring";
  }
}

export function isKeychainDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[KEYCHAIN_TOGGLE_ENV]?.trim().toLowerCase();
  return value === "off" || value === "0" || value === "false" || value === "disabled";
}

type KeyringModule = typeof import("@napi-rs/keyring");

/**
 * Create the OS keychain store, or `undefined` when disabled.
 * The native module loads lazily, so a missing prebuilt binary only
 * surfaces as a soft failure on first use.
 */
export function createOsSecretStore(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): SecretStore | undefined {
  if (isKeychainDisabled(env)) {
    return undefined;
  }

  // On Linux, require Secret Service. The library's default fallback is the
  // kernel keyring, which is wiped on logout/reboot, so the password would
  // silently disappear. Failing here sends callers to the `.env` fallback.
  const options = platform === "linux" ? { linux: { store: "secret-service" as const } } : undefined;

  let modulePromise: Promise<KeyringModule> | undefined;
  const entryFor = async (account: string) => {
    modulePromise ??= import("@napi-rs/keyring");
    const keyring = await modulePromise;
    return new keyring.AsyncEntry(KEYCHAIN_SERVICE, account, options);
  };

  return {
    label: keychainLabel(platform),
    async get(account) {
      const value = await (await entryFor(account)).getPassword();
      return value ?? undefined;
    },
    async set(account, secret) {
      await (await entryFor(account)).setPassword(secret);
    },
    async delete(account) {
      await (await entryFor(account)).deletePassword();
    },
  };
}

function describeError(err: unknown, secret?: string): string {
  let message = err instanceof Error ? err.message : String(err);
  if (secret) {
    message = message.split(secret).join("[REDACTED]");
  }
  return message.trim() || "unknown keychain error";
}

/** Save a router password and confirm it reads back. Never throws. */
export async function saveRouterPassword(
  store: SecretStore | undefined,
  deviceId: string,
  password: string,
  role: RouterLoginRole = "admin",
): Promise<PasswordSaveResult> {
  if (!store) {
    return { location: "env", reason: `OS keychain turned off (${KEYCHAIN_TOGGLE_ENV}=off)` };
  }
  const account = routerPasswordAccount(deviceId, role);
  try {
    await store.set(account, password);
    const readBack = await store.get(account);
    if (readBack !== password) {
      return { location: "env", reason: "the keychain did not return the saved password" };
    }
    return { location: "keychain", label: store.label };
  } catch (err) {
    return { location: "env", reason: describeError(err, password) };
  }
}

/** Read a router password from the keychain. Never throws. */
export async function readRouterPassword(
  store: SecretStore | undefined,
  deviceId: string,
  role: RouterLoginRole = "admin",
): Promise<PasswordReadResult> {
  if (!store) {
    return {};
  }
  try {
    const password = await store.get(routerPasswordAccount(deviceId, role));
    return password ? { password } : {};
  } catch (err) {
    return { error: describeError(err) };
  }
}

/** Remove a router password from the keychain. Never throws. */
export async function deleteRouterPassword(
  store: SecretStore | undefined,
  deviceId: string,
  role: RouterLoginRole = "admin",
): Promise<void> {
  if (!store) {
    return;
  }
  try {
    await store.delete(routerPasswordAccount(deviceId, role));
  } catch {
    // Best effort: a missing or locked keychain leaves nothing to clean up here.
  }
}

let defaultStore: SecretStore | undefined | null = null;

/** Process-wide OS keychain store used by the SSH layer (created on first use). */
export function getDefaultSecretStore(): SecretStore | undefined {
  if (defaultStore === null) {
    defaultStore = createOsSecretStore();
  }
  return defaultStore;
}

/** Test hook: replace (or reset with `null`) the process-wide store. */
export function setDefaultSecretStore(store: SecretStore | undefined | null): void {
  defaultStore = store;
}
