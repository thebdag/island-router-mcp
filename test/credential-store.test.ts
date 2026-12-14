import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createOsSecretStore,
  deleteRouterPassword,
  isKeychainDisabled,
  keychainLabel,
  readRouterPassword,
  routerPasswordAccount,
  saveRouterPassword,
  type SecretStore,
} from "../src/credentialStore.js";
import type { InstallerDeps, PromptAdapter, RouterAdapter } from "../src/installer/prompts.js";
import {
  forgetRouterPasswords,
  migrateEnvPassword,
  passwordDeviceIds,
} from "../src/installer/steps/credentials.js";
import { runRouterStep } from "../src/installer/steps/router.js";
import { resolveRouterPassword, type DeviceConfig } from "../src/islandSsh.js";

function memoryStore(label = "Test Keychain") {
  const data = new Map<string, string>();
  const store: SecretStore = {
    label,
    get: async (account) => data.get(account),
    set: async (account, secret) => {
      data.set(account, secret);
    },
    delete: async (account) => {
      data.delete(account);
    },
  };
  return { store, data };
}

function brokenStore(message: string): SecretStore {
  const fail = async () => {
    throw new Error(message);
  };
  return { label: "Broken Keychain", get: fail, set: fail, delete: fail };
}

const device: DeviceConfig = {
  id: "island-edge-1",
  host: "192.168.2.1",
  port: 22,
  username: "admin",
  authMethod: "password",
};

describe("credentialStore", () => {
  it("names the keychain per platform and honours ISLAND_KEYCHAIN=off", () => {
    expect(keychainLabel("darwin")).toBe("macOS Keychain");
    expect(keychainLabel("win32")).toBe("Windows Credential Manager");
    expect(keychainLabel("linux")).toBe("Secret Service keyring");
    expect(isKeychainDisabled({ ISLAND_KEYCHAIN: "off" })).toBe(true);
    expect(isKeychainDisabled({ ISLAND_KEYCHAIN: "FALSE" })).toBe(true);
    expect(isKeychainDisabled({})).toBe(false);
    expect(createOsSecretStore("linux", { ISLAND_KEYCHAIN: "off" })).toBeUndefined();
    expect(createOsSecretStore("darwin", {})?.label).toBe("macOS Keychain");
  });

  it("saves to the keychain and confirms the value reads back", async () => {
    const { store, data } = memoryStore();
    const res = await saveRouterPassword(store, "island-edge-1", "S3cret!@^&");
    expect(res).toEqual({ location: "keychain", label: "Test Keychain" });
    expect(data.get(routerPasswordAccount("island-edge-1"))).toBe("S3cret!@^&");
    expect(await readRouterPassword(store, "island-edge-1")).toEqual({ password: "S3cret!@^&" });
  });

  it("falls back to .env when the keychain is off, broken, or does not read back", async () => {
    expect(await saveRouterPassword(undefined, "r1", "pw")).toMatchObject({ location: "env" });

    const broken = await saveRouterPassword(brokenStore("no dbus for pw-xyz"), "r1", "pw-xyz");
    expect(broken.location).toBe("env");
    // The password never leaks into the reason shown to the user
    expect(broken.location === "env" && broken.reason).not.toContain("pw-xyz");

    const lossy: SecretStore = { ...memoryStore().store, get: async () => undefined };
    expect(await saveRouterPassword(lossy, "r1", "pw")).toMatchObject({ location: "env" });
  });

  it("reports read errors without throwing, and delete is best effort", async () => {
    expect(await readRouterPassword(undefined, "r1")).toEqual({});
    expect(await readRouterPassword(brokenStore("keyring locked"), "r1")).toEqual({
      error: "keyring locked",
    });
    await expect(deleteRouterPassword(brokenStore("locked"), "r1")).resolves.toBeUndefined();
    await expect(deleteRouterPassword(undefined, "r1")).resolves.toBeUndefined();

    const { store, data } = memoryStore();
    data.set(routerPasswordAccount("a"), "1");
    data.set(routerPasswordAccount("b"), "2");
    await forgetRouterPasswords(store, ["a", "b", "a"]);
    expect(data.size).toBe(0);
  });

  it("keeps the read-only login password in its own entry", async () => {
    expect(routerPasswordAccount("r1")).toBe("router:r1");
    expect(routerPasswordAccount("r1", "read")).toBe("router:r1:read");

    const { store, data } = memoryStore();
    await saveRouterPassword(store, "r1", "admin-pw");
    await saveRouterPassword(store, "r1", "read-pw", "read");
    expect(await readRouterPassword(store, "r1")).toEqual({ password: "admin-pw" });
    expect(await readRouterPassword(store, "r1", "read")).toEqual({ password: "read-pw" });

    // Narrowed forget (key auth for admin) keeps the read-only entry.
    await forgetRouterPasswords(store, ["r1"], ["admin"]);
    expect([...data.keys()]).toEqual(["router:r1:read"]);
    await forgetRouterPasswords(store, ["r1"]);
    expect(data.size).toBe(0);
  });
});

describe("resolveRouterPassword", () => {
  const savedEnv = process.env["ROUTER_PASS"];
  const savedReadEnv = process.env["ROUTER_READ_PASS"];
  afterEach(() => {
    if (savedEnv === undefined) delete process.env["ROUTER_PASS"];
    else process.env["ROUTER_PASS"] = savedEnv;
    if (savedReadEnv === undefined) delete process.env["ROUTER_READ_PASS"];
    else process.env["ROUTER_READ_PASS"] = savedReadEnv;
  });

  it("the read-only login uses ROUTER_READ_PASS or its own keychain entry, never the admin password", async () => {
    const readDevice: DeviceConfig = { ...device, username: "user", loginRole: "read" };
    const { store, data } = memoryStore();
    data.set(routerPasswordAccount(device.id), "admin-keychain");
    process.env["ROUTER_PASS"] = "admin-env";
    delete process.env["ROUTER_READ_PASS"];

    await expect(resolveRouterPassword(readDevice, undefined, store)).rejects.toThrow(/read-only login/);

    data.set(routerPasswordAccount(device.id, "read"), "read-keychain");
    expect(await resolveRouterPassword(readDevice, undefined, store)).toBe("read-keychain");

    process.env["ROUTER_READ_PASS"] = "read-env";
    expect(await resolveRouterPassword(readDevice, undefined, store)).toBe("read-env");
    // The admin login is unaffected by the read-only settings.
    expect(await resolveRouterPassword(device, undefined, store)).toBe("admin-env");
  });

  it("prefers explicit, then ROUTER_PASS, then the keychain", async () => {
    const { store, data } = memoryStore();
    data.set(routerPasswordAccount(device.id), "from-keychain");

    delete process.env["ROUTER_PASS"];
    expect(await resolveRouterPassword(device, undefined, store)).toBe("from-keychain");

    process.env["ROUTER_PASS"] = "from-env";
    expect(await resolveRouterPassword(device, undefined, store)).toBe("from-env");
    expect(await resolveRouterPassword(device, "explicit", store)).toBe("explicit");
  });

  it("explains how to fix a missing or locked keychain password", async () => {
    delete process.env["ROUTER_PASS"];
    await expect(resolveRouterPassword(device, undefined, memoryStore().store)).rejects.toThrow(
      /No saved password for device 'island-edge-1'.*npx island-router-mcp/,
    );
    await expect(
      resolveRouterPassword(device, undefined, brokenStore("collection is locked")),
    ).rejects.toThrow(/could not be read \(collection is locked\)/);
  });
});

describe("migrateEnvPassword", () => {
  let dir: string;
  let envPath: string;
  const origHome = process.env["HOME"];

  beforeEach(() => {
    // .env paths must sit inside HOME or cwd (safePath confinement)
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "island-cred-test-"));
    process.env["HOME"] = dir;
    envPath = path.join(dir, ".env");
  });
  afterEach(() => {
    if (origHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = origHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const keyDevice: DeviceConfig = { ...device, id: "edge-key", authMethod: "key" };

  it("picks every password device, or the env fallback when there is no inventory", () => {
    expect(passwordDeviceIds([device, keyDevice, device], {})).toEqual(["island-edge-1"]);
    expect(passwordDeviceIds([keyDevice], {})).toEqual([]);
    expect(passwordDeviceIds([], { ISLAND_DEVICE_ID: "lab" })).toEqual(["lab"]);
    expect(passwordDeviceIds([], {})).toEqual(["island-default"]);
  });

  it("moves ROUTER_PASS into the keychain and removes it from .env", async () => {
    fs.writeFileSync(envPath, "ROUTER_IP=192.168.2.1\nROUTER_PASS='Old!Pass'\nOTHER=1\n");
    const { store, data } = memoryStore();

    const res = await migrateEnvPassword(store, envPath, [device, keyDevice], "linux");

    expect(res).toEqual({ status: "moved", label: "Test Keychain", deviceIds: ["island-edge-1"] });
    expect(data.get(routerPasswordAccount("island-edge-1"))).toBe("Old!Pass");
    const env = fs.readFileSync(envPath, "utf8");
    expect(env).not.toContain("ROUTER_PASS");
    expect(env).toContain("ROUTER_IP=192.168.2.1");
    expect(env).toContain("OTHER=1");
  });

  it("leaves .env untouched when the keychain cannot store it", async () => {
    const original = "ROUTER_PASS='Old!Pass'\n";
    fs.writeFileSync(envPath, original);

    expect(await migrateEnvPassword(brokenStore("no keyring"), envPath, [device], "linux")).toEqual(
      { status: "kept", reason: "no keyring" },
    );
    expect(await migrateEnvPassword(undefined, envPath, [device], "linux")).toMatchObject({
      status: "kept",
    });
    expect(fs.readFileSync(envPath, "utf8")).toBe(original);
  });

  it("does nothing when .env has no password", async () => {
    expect(await migrateEnvPassword(memoryStore().store, envPath, [device], "linux")).toEqual({
      status: "none",
    });
  });
});

describe("runRouterStep password handling", () => {
  const CANCEL = Symbol("cancel");

  function harness(answers: unknown[]) {
    let idx = 0;
    const warnings: string[] = [];
    const passwordMessages: string[] = [];
    const selectInitials: unknown[] = [];
    const next = <T>(validate?: (v: string) => string | Error | undefined): T => {
      const val = answers[idx++] as T;
      if (typeof val === "string" && validate) {
        const err = validate(val);
        if (err) throw new Error(`rejected '${val}': ${err}`);
      }
      return val;
    };
    const prompts: PromptAdapter = {
      text: async (o) => next(o.validate),
      password: async (o) => {
        passwordMessages.push(o.message);
        return next(o.validate);
      },
      confirm: async () => next(),
      select: async (o) => {
        selectInitials.push(o.initialValue);
        return next();
      },
      multiselect: async () => next(),
      spinner: () => ({ start: () => {}, message: () => {}, stop: () => {} }),
      print: () => {},
      info: () => {},
      success: () => {},
      warn: (m) => warnings.push(m),
      error: () => {},
      note: () => {},
      isCancel: (v): v is symbol => v === CANCEL,
    };
    return { prompts, warnings, passwordMessages, selectInitials };
  }

  const version = {
    firmware: "4.1",
    model: "",
    serialNumber: "",
    uptime: "",
    buildDate: "",
    hostname: "Router",
    raw: "",
  };

  it("lets the user keep a password already saved in the keychain", async () => {
    const { store, data } = memoryStore();
    data.set(routerPasswordAccount("island-edge-1"), "Saved!Pass");
    const h = harness(["island-edge-1", "192.168.2.1", "22", "admin", "password", "", "Primary"]);
    const router: RouterAdapter = {
      testConnection: vi.fn().mockResolvedValue(version),
      configureSyslog: vi.fn(),
    };

    const res = await runRouterStep({ prompts: h.prompts, router, secrets: store } as unknown as InstallerDeps);

    expect(h.passwordMessages[0]).toContain("leave blank to keep the saved one");
    expect(router.testConnection).toHaveBeenCalledWith(expect.anything(), "Saved!Pass");
    expect(res.password).toBe("Saved!Pass");
  });

  it("still requires a password when none is saved", async () => {
    const h = harness(["island-edge-1", "192.168.2.1", "22", "admin", "password", ""]);
    const router: RouterAdapter = { testConnection: vi.fn(), configureSyslog: vi.fn() };
    await expect(
      runRouterStep({ prompts: h.prompts, router, secrets: undefined } as unknown as InstallerDeps),
    ).rejects.toThrow(/Password cannot be empty/);
  });

  it("explains a rejected SSH key and steers the retry to password login", async () => {
    const h = harness([
      // first attempt: key auth
      "island-edge-1",
      "192.168.2.1",
      "22",
      "admin",
      "key",
      "~/.ssh/id_ed25519",
      "Primary",
      "reenter",
      // second attempt: password auth
      "island-edge-1",
      "192.168.2.1",
      "22",
      "admin",
      "password",
      "NewPass!1",
      "Primary",
    ]);
    const router: RouterAdapter = {
      testConnection: vi
        .fn()
        .mockRejectedValueOnce(new Error("All configured authentication methods failed"))
        .mockResolvedValueOnce(version),
      configureSyslog: vi.fn(),
    };

    const res = await runRouterStep({
      prompts: h.prompts,
      router,
      secrets: undefined,
      serverEntrypoint: "/opt/island-router-mcp/build/server.js",
      // A failed login starts the router's 60 s cooldown; skip the real wait here.
      now: () => new Date(0),
      sleep: async () => {},
    } as unknown as InstallerDeps);

    expect(h.warnings.join("\n")).toContain("router rejected your SSH key");
    // selects: auth method, proceed menu, auth method again
    expect(h.selectInitials).toEqual(["password", "reenter", "password"]);
    expect(res.device.authMethod).toBe("password");
    expect(res.password).toBe("NewPass!1");
  });
});
