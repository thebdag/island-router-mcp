import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureAuditSink, type AuditRecord } from "../src/core/audit.js";
import { ReadOnlyModeError } from "../src/core/readOnly.js";
import type { SecretStore } from "../src/credentialStore.js";
import { runInstaller } from "../src/installer/index.js";
import {
  createDefaultRouterAdapter,
  type ExecAdapter,
  type InstallerDeps,
  type PromptAdapter,
  type RouterAdapter,
} from "../src/installer/prompts.js";
import { GRAFANA_PASSWORD_PENDING_KEY, runGrafanaStep } from "../src/installer/steps/grafana.js";
import { extractHostKeyFingerprint, runRouterStep } from "../src/installer/steps/router.js";
import { readComposeEnvValue, upsertEnvFile } from "../src/installer/steps/storage.js";
import { verifyHostKey } from "../src/islandSsh.js";
import { answerReadLoginPrompt, isReadLoginPrompt } from "./helpers/readLoginPrompt.js";

const CANCEL = Symbol("cancel");
const CAPS = { isColor: false, isUnicode: true, columns: 100 };
const VERSION = {
  firmware: "4.1",
  model: "",
  serialNumber: "",
  uptime: "",
  buildDate: "",
  hostname: "Router",
  raw: "",
};

interface Harness {
  adapter: PromptAdapter;
  logs: string[];
  selects: Array<{ initialValue: unknown; values: unknown[]; hints: unknown[] }>;
  confirms: Array<{ message: string; initialValue: unknown }>;
}

function scripted(answers: unknown[]): Harness {
  let idx = 0;
  const logs: string[] = [];
  const selects: Harness["selects"] = [];
  const confirms: Harness["confirms"] = [];
  const next = <T>(validate?: (v: string) => string | Error | undefined): T => {
    if (idx >= answers.length) throw new Error(`Scripted prompts exhausted at index ${idx}`);
    const val = answers[idx++] as T;
    if (typeof val === "string" && validate) {
      const err = validate(val);
      if (err) throw new Error(`Prompt validation rejected '${val}': ${err}`);
    }
    return val;
  };
  const adapter: PromptAdapter = {
    text: async (o) => next(o.validate),
    password: async (o) => next(o.validate),
    confirm: async (o) => {
      if (isReadLoginPrompt(o.message)) {
        const answer = answerReadLoginPrompt(answers, idx);
        if (answer.consumed) idx += 1;
        return answer.value;
      }
      confirms.push({ message: o.message, initialValue: o.initialValue });
      return next();
    },
    select: async (o) => {
      selects.push({
        initialValue: o.initialValue,
        values: o.options.map((x) => x.value),
        hints: o.options.map((x) => x.hint),
      });
      return next();
    },
    multiselect: async () => next(),
    spinner: () => ({
      start: () => {},
      message: () => {},
      stop: (msg) => logs.push(msg),
    }),
    print: (l) => logs.push(l),
    info: (m) => logs.push(m),
    success: (m) => logs.push(m),
    warn: (m) => logs.push(m),
    error: (m) => logs.push(m),
    note: (m) => logs.push(m),
    isCancel: (v): v is symbol => v === CANCEL,
  };
  return { adapter, logs, selects, confirms };
}

function memoryStore() {
  const data = new Map<string, string>();
  const store: SecretStore = {
    label: "Test Keychain",
    get: async (a) => data.get(a),
    set: async (a, s) => {
      data.set(a, s);
    },
    delete: async (a) => {
      data.delete(a);
    },
  };
  return { store, data };
}

let tempHome: string;
let origHome: string | undefined;

beforeEach(() => {
  origHome = process.env["HOME"];
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "island-decisions-test-"));
  process.env["HOME"] = tempHome;
});

afterEach(() => {
  if (origHome === undefined) delete process.env["HOME"];
  else process.env["HOME"] = origHome;
  fs.rmSync(tempHome, { recursive: true, force: true });
});

describe("decision 1: trust an unknown router host key from inside setup", () => {
  const unknownReason = verifyHostKey(
    { host: "192.168.2.1", port: 22 },
    crypto.randomBytes(51),
    { knownHostsPaths: [], insecureOptIn: false },
  ).reason!;
  const fingerprint = extractHostKeyFingerprint(unknownReason)!;
  const ROUTER_ANSWERS = ["island-edge-1", "192.168.2.1", "22", "admin", "password", "Pass!1", "Primary"];

  function deps(h: Harness, router: RouterAdapter): InstallerDeps {
    return {
      prompts: h.adapter,
      router,
      secrets: undefined,
      now: () => new Date("2026-12-10T00:00:00Z"),
      sleep: vi.fn(async () => {}),
      serverEntrypoint: "/opt/island-router-mcp/build/server.js",
    } as unknown as InstallerDeps;
  }

  it("reads the fingerprint out of the host-key error", () => {
    expect(fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]+=*$/);
    expect(extractHostKeyFingerprint("All configured authentication methods failed")).toBeUndefined();
  });

  it("pins the fingerprint only after an explicit yes, then retries with it", async () => {
    const h = scripted([...ROUTER_ANSWERS, "trust", true]);
    const router: RouterAdapter = {
      testConnection: vi
        .fn()
        .mockRejectedValueOnce(new Error(unknownReason))
        .mockResolvedValueOnce(VERSION),
      configureSyslog: vi.fn(),
    };

    const res = await runRouterStep(deps(h, router));

    const menu = h.selects.at(-1)!;
    expect(menu.values[0]).toBe("trust");
    expect(menu.hints[0]).toBe(fingerprint);
    expect(menu.initialValue).toBe("retry"); // trusting is never the default
    expect(h.confirms.at(-1)?.initialValue).toBe(false);
    expect(h.confirms.at(-1)?.message).toContain(fingerprint);
    expect(vi.mocked(router.testConnection).mock.calls[1]![0].hostKeyFingerprint).toBe(fingerprint);
    expect(res.verified).toBe(true);
    expect(res.device.hostKeyFingerprint).toBe(fingerprint);
  });

  it("goes back to the menu when the user says no, and pins nothing", async () => {
    const h = scripted([...ROUTER_ANSWERS, "trust", false, "save_unverified"]);
    const router: RouterAdapter = {
      testConnection: vi.fn().mockRejectedValue(new Error(unknownReason)),
      configureSyslog: vi.fn(),
    };

    const res = await runRouterStep(deps(h, router));

    expect(h.selects.filter((s) => s.values.includes("trust"))).toHaveLength(2);
    expect(res.verified).toBe(false);
    expect(res.device.hostKeyFingerprint).toBeUndefined();
    expect(router.testConnection).toHaveBeenCalledTimes(1);
  });

  it("does not offer trust for other failures", async () => {
    const h = scripted([...ROUTER_ANSWERS, "save_unverified"]);
    const router: RouterAdapter = {
      testConnection: vi.fn().mockRejectedValue(new Error("connect ECONNREFUSED 192.168.2.1:22")),
      configureSyslog: vi.fn(),
    };
    await runRouterStep(deps(h, router));
    expect(h.selects.at(-1)!.values).not.toContain("trust");
  });
});

describe("decisions 3 and 4: rename replaces, Fresh reset confirms and defers", () => {
  const router: RouterAdapter = {
    testConnection: vi.fn().mockResolvedValue(VERSION),
    configureSyslog: vi.fn(),
  };

  async function firstRun(configRoot: string, store: SecretStore, id = "admin") {
    const h = scripted([id, "192.168.2.1", "22", "admin", "password", "First!1", "Primary", [], false, false]);
    const res = await runInstaller({
      argv: [],
      isTty: true,
      configRoot,
      deps: {
        prompts: h.adapter,
        router,
        axiHooks: { installHooks: vi.fn(() => ({ claude: true, codex: true, opencode: true, errors: [] })) },
        homeDir: tempHome,
        caps: CAPS,
        secrets: store,
        serverEntrypoint: "/opt/island-router-mcp/build/server.js",
      },
    });
    expect(res.exitCode).toBe(0);
  }

  it("renaming the router in Update router credentials replaces the old entry and its password", async () => {
    const configRoot = path.join(tempHome, ".island-router");
    const { store, data } = memoryStore();
    await firstRun(configRoot, store, "admin");
    expect(data.get("router:admin")).toBe("First!1");

    const h = scripted([
      "update_router",
      "island-edge-1",
      "192.168.2.1",
      "22",
      "admin",
      "password",
      "Second!2",
      "Primary",
    ]);
    const res = await runInstaller({
      argv: [],
      isTty: true,
      configRoot,
      deps: { prompts: h.adapter, router, homeDir: tempHome, caps: CAPS, secrets: store },
    });

    expect(res.exitCode).toBe(0);
    const ids = (
      JSON.parse(fs.readFileSync(path.join(configRoot, "devices.json"), "utf8")) as Array<{ id: string }>
    ).map((d) => d.id);
    expect(ids).toEqual(["island-edge-1"]);
    expect(data.has("router:admin")).toBe(false);
    expect(data.get("router:island-edge-1")).toBe("Second!2");
    expect(h.logs.join("\n")).toContain("Renamed router 'admin' to 'island-edge-1'");
  });

  it("declining the Fresh reset confirmation returns to the menu and deletes nothing", async () => {
    const configRoot = path.join(tempHome, ".island-router");
    const { store, data } = memoryStore();
    await firstRun(configRoot, store);

    const h = scripted(["fresh_reset", false, "rewire_clients", [], false]);
    const res = await runInstaller({
      argv: [],
      isTty: true,
      configRoot,
      deps: {
        prompts: h.adapter,
        router,
        axiHooks: { installHooks: vi.fn(() => ({ claude: true, codex: true, opencode: true, errors: [] })) },
        homeDir: tempHome,
        caps: CAPS,
        secrets: store,
        serverEntrypoint: "/opt/island-router-mcp/build/server.js",
      },
    });

    expect(res.exitCode).toBe(0);
    expect(h.confirms[0]?.initialValue).toBe(false);
    expect(h.confirms[0]?.message).toContain("Nothing is deleted until the new router settings are saved");
    expect(fs.existsSync(path.join(configRoot, "devices.json"))).toBe(true);
    expect(data.get("router:admin")).toBe("First!1");
  });

  it("a confirmed Fresh reset stops the Grafana containers and carries the Grafana password over", async () => {
    const configRoot = path.join(tempHome, ".island-router");
    const { store, data } = memoryStore();
    await firstRun(configRoot, store);
    const obsDir = path.join(configRoot, "observability");
    fs.mkdirSync(obsDir, { recursive: true });
    fs.writeFileSync(path.join(obsDir, "docker-compose.yml"), "services: {}\n");
    upsertEnvFile(path.join(obsDir, ".env"), { GRAFANA_ADMIN_PASSWORD: "old's-pass\"1$x" }, "linux", "compose");

    const calls: Array<{ args: string[]; cwd?: string; input?: string }> = [];
    const exec: ExecAdapter = {
      exec: vi.fn(async (_cmd: string, args: string[], opts?: { cwd?: string; input?: string }) => {
        calls.push({ args, cwd: opts?.cwd, input: opts?.input });
        return { stdout: "ok", stderr: "", exitCode: 0 };
      }),
    };
    const h = scripted([
      "fresh_reset",
      true,
      // router step
      "admin",
      "192.168.2.1",
      "22",
      "admin",
      "password",
      "",
      "Primary",
      // ai hosts, hooks
      [],
      false,
      // grafana: opt-in, local, no ETL, no topics, no advanced, keep password, LAN IP, push syslog
      true,
      "local",
      false,
      "",
      false,
      "keep",
      "192.168.2.50",
      false,
    ]);

    const res = await runInstaller({
      argv: [],
      isTty: true,
      configRoot,
      healthTimeoutMs: 50,
      healthPollIntervalMs: 10,
      deps: {
        prompts: h.adapter,
        router,
        exec,
        fetch: vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => "ok" }),
        axiHooks: { installHooks: vi.fn(() => ({ claude: true, codex: true, opencode: true, errors: [] })) },
        homeDir: tempHome,
        caps: CAPS,
        secrets: store,
        detectLanIpv4: () => "192.168.2.50",
        serverEntrypoint: "/opt/island-router-mcp/build/server.js",
      },
    });

    expect(res.exitCode).toBe(0);
    expect(calls[0]).toMatchObject({ args: ["compose", "down"], cwd: obsDir });
    // "Keep" was the default and the old password survives the reset, so no reset command runs
    const passwordMenu = h.selects.find((s) => s.values.includes("keep"));
    expect(passwordMenu?.initialValue).toBe("keep");
    expect(readComposeEnvValue(path.join(obsDir, ".env"), "GRAFANA_ADMIN_PASSWORD")).toBe(`old's-pass"1$x`);
    expect(calls.some((c) => c.args.includes("reset-admin-password"))).toBe(false);
    // The blank password kept the saved router password through the reset
    expect(data.get("router:admin")).toBe("First!1");
    expect(h.logs.join("\n")).toContain("Grafana containers stopped");
  });
});

describe("Fresh reset keeps the Grafana password on disk", () => {
  it("saves it again right after clearing, so cancelling before the Grafana step cannot lose it", async () => {
    const configRoot = path.join(tempHome, ".island-router");
    const { store } = memoryStore();
    const router: RouterAdapter = {
      testConnection: vi.fn().mockResolvedValue(VERSION),
      configureSyslog: vi.fn(),
    };
    const deps = { router, homeDir: tempHome, caps: CAPS, secrets: store };
    const first = scripted(["admin", "192.168.2.1", "22", "admin", "password", "First!1", "Primary", CANCEL]);
    await runInstaller({ argv: [], isTty: true, configRoot, deps: { ...deps, prompts: first.adapter } });
    // An earlier run saved a new Grafana password that Grafana has not accepted yet.
    const obsEnv = path.join(configRoot, "observability", ".env");
    fs.mkdirSync(path.dirname(obsEnv), { recursive: true });
    upsertEnvFile(
      obsEnv,
      { GRAFANA_ADMIN_PASSWORD: "isl-oldoldold", [GRAFANA_PASSWORD_PENDING_KEY]: "1" },
      "linux",
      "compose",
    );

    // Fresh reset (confirmed), new router settings, then cancel at the AI hosts step.
    const h = scripted(["fresh_reset", true, "admin", "192.168.2.1", "22", "admin", "password", "", "Primary", CANCEL]);
    const res = await runInstaller({ argv: [], isTty: true, configRoot, deps: { ...deps, prompts: h.adapter } });

    expect(res.exitCode).toBe(130);
    expect(readComposeEnvValue(obsEnv, "GRAFANA_ADMIN_PASSWORD")).toBe("isl-oldoldold");
    expect(readComposeEnvValue(obsEnv, "GF_SECURITY_ADMIN_PASSWORD")).toBe("isl-oldoldold");
    expect(readComposeEnvValue(obsEnv, GRAFANA_PASSWORD_PENDING_KEY)).toBe("1");
    if (process.platform !== "win32") {
      expect(fs.statSync(obsEnv).mode & 0o777).toBe(0o600);
    }
    expect(h.logs[h.logs.length - 1]!.replace(/\s+/g, " ")).toContain("Kept the Grafana admin password");
  });
});

describe("decision 5: Grafana password on re-run", () => {
  function grafanaDeps(h: Harness, exec: ExecAdapter): InstallerDeps {
    return {
      prompts: h.adapter,
      exec,
      fetch: vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => "ok" }),
      router: { testConnection: vi.fn(), configureSyslog: vi.fn() },
      platform: "linux",
      randomHex: () => "abcdefabcdefabcdefabcdef",
      detectLanIpv4: () => "192.168.2.50",
      sleep: async () => {},
      serverEntrypoint: "/opt/island-router-mcp/build/server.js",
    } as unknown as InstallerDeps;
  }

  it("sets a new password inside the running Grafana over stdin when the user asks for one", async () => {
    const configRoot = path.join(tempHome, ".island-router");
    const obsDir = path.join(configRoot, "observability");
    fs.mkdirSync(obsDir, { recursive: true });
    upsertEnvFile(path.join(obsDir, ".env"), { GRAFANA_ADMIN_PASSWORD: "isl-oldoldold" }, "linux", "compose");

    const calls: Array<{ args: string[]; input?: string }> = [];
    const exec: ExecAdapter = {
      exec: vi.fn(async (_c: string, args: string[], opts?: { input?: string }) => {
        calls.push({ args, input: opts?.input });
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
    };
    const h = scripted([true, "local", false, "", false, "generate", "192.168.2.50"]);

    const res = await runGrafanaStep(grafanaDeps(h, exec), {
      configRoot,
      envPath: path.join(configRoot, ".env"),
      routerVerified: false,
      healthTimeoutMs: 50,
      healthPollIntervalMs: 10,
    });

    expect(res.grafanaPassword).toBe("isl-abcdefabcdefabcdefabcdef");
    const reset = calls.find((c) => c.args.includes("reset-admin-password"));
    expect(reset?.args).toEqual([
      "compose",
      "exec",
      "-T",
      "grafana",
      "grafana",
      "cli",
      "admin",
      "reset-admin-password",
      "--password-from-stdin",
    ]);
    expect(reset?.input).toBe("isl-abcdefabcdefabcdefabcdef");
    expect(h.logs.join("\n")).toContain("Grafana admin password updated");
  });

  it("warns how to apply a new password when Grafana could not be updated", async () => {
    const configRoot = path.join(tempHome, ".island-router");
    const obsDir = path.join(configRoot, "observability");
    fs.mkdirSync(obsDir, { recursive: true });
    upsertEnvFile(path.join(obsDir, ".env"), { GRAFANA_ADMIN_PASSWORD: "isl-oldoldold" }, "linux", "compose");
    // Docker is not available, so the stack is only scaffolded
    const exec: ExecAdapter = {
      exec: vi.fn(async () => ({ stdout: "", stderr: "Cannot connect to the Docker daemon", exitCode: 1 })),
    };
    const h = scripted([true, "local", false, "", false, "generate", "192.168.2.50"]);

    await runGrafanaStep(grafanaDeps(h, exec), {
      configRoot,
      envPath: path.join(configRoot, ".env"),
      routerVerified: false,
    });

    expect(h.logs.join("\n")).toContain("Grafana keeps its earlier admin password until it is reset");
    expect(h.logs.join("\n")).not.toContain("isl-abcdef");
  });

  it("first-time setup offers no keep option", async () => {
    const configRoot = path.join(tempHome, ".island-router");
    const exec: ExecAdapter = { exec: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 1 })) };
    const h = scripted([true, "local", false, "", false, "generate", "192.168.2.50"]);
    await runGrafanaStep(grafanaDeps(h, exec), {
      configRoot,
      envPath: path.join(configRoot, ".env"),
      routerVerified: false,
    });
    const menu = h.selects.find((s) => s.values.includes("generate"));
    expect(menu?.values).not.toContain("keep");
    expect(menu?.initialValue).toBe("generate");
  });

  it("keeps retrying a new password until Grafana accepts it, even when the user picks Keep", async () => {
    const configRoot = path.join(tempHome, ".island-router");
    const obsEnv = path.join(configRoot, "observability", ".env");
    fs.mkdirSync(path.dirname(obsEnv), { recursive: true });
    upsertEnvFile(obsEnv, { GRAFANA_ADMIN_PASSWORD: "isl-oldoldold" }, "linux", "compose");
    const ctx = {
      configRoot,
      envPath: path.join(configRoot, ".env"),
      routerVerified: false,
      healthTimeoutMs: 50,
      healthPollIntervalMs: 10,
    };
    const resets: string[] = [];
    let dockerUp = false;
    const exec: ExecAdapter = {
      exec: vi.fn(async (_c: string, args: string[], opts?: { input?: string }) => {
        if (args.includes("reset-admin-password")) resets.push(opts?.input ?? "");
        return dockerUp
          ? { stdout: "", stderr: "", exitCode: 0 }
          : { stdout: "", stderr: "Cannot connect to the Docker daemon", exitCode: 1 };
      }),
    };
    const answers = (pass: string) => [true, "local", false, "", false, pass, "192.168.2.50"];

    // Run 1: Docker is down, so the new password is saved but not applied yet.
    await runGrafanaStep(grafanaDeps(scripted(answers("generate")), exec), ctx);
    expect(readComposeEnvValue(obsEnv, GRAFANA_PASSWORD_PENDING_KEY)).toBe("1");
    expect(resets).toEqual([]);

    // Run 2: keeping the saved password still applies it, then clears the marker.
    dockerUp = true;
    await runGrafanaStep(grafanaDeps(scripted(answers("keep")), exec), ctx);
    expect(resets).toEqual(["isl-abcdefabcdefabcdefabcdef"]);
    expect(readComposeEnvValue(obsEnv, GRAFANA_PASSWORD_PENDING_KEY)).toBeUndefined();

    // Run 3: once Grafana has it, Keep changes nothing.
    await runGrafanaStep(grafanaDeps(scripted(answers("keep")), exec), ctx);
    expect(resets).toHaveLength(1);
  });
});

describe("decision 6: default syslog level", () => {
  it("defaults to 5 (informational) instead of 6 (debug)", async () => {
    const configRoot = path.join(tempHome, ".island-router");
    // opt-in, existing receiver, no ETL, no topics, no advanced, receiver IP, Grafana URL
    const h = scripted([true, "existing", false, "", false, "192.168.2.50", ""]);
    const res = await runGrafanaStep(
      {
        prompts: h.adapter,
        exec: { exec: vi.fn() },
        fetch: vi.fn(),
        router: { testConnection: vi.fn(), configureSyslog: vi.fn() },
        platform: "linux",
        detectLanIpv4: () => "192.168.2.50",
        serverEntrypoint: "/opt/island-router-mcp/build/server.js",
      } as unknown as InstallerDeps,
      { configRoot, envPath: path.join(configRoot, ".env"), routerVerified: false },
    );
    expect(res.syslogTarget).toContain("level 5");
    expect(h.confirms.some((c) => c.message.includes("5 = "))).toBe(true);
  });
});

describe("an unusable devices.json is moved aside or left alone, never overwritten", () => {
  const router: RouterAdapter = {
    testConnection: vi.fn().mockResolvedValue(VERSION),
    configureSyslog: vi.fn(),
  };
  const BROKEN = '[{"id": "edge-old", "host": "192.168.2.9", "username": "admin", "authMethod": "password"},';

  function deps(h: Harness, store: SecretStore): Partial<InstallerDeps> {
    return {
      prompts: h.adapter,
      router,
      axiHooks: { installHooks: vi.fn(() => ({ claude: true, codex: true, opencode: true, errors: [] })) },
      homeDir: tempHome,
      caps: CAPS,
      secrets: store,
      serverEntrypoint: "/opt/island-router-mcp/build/server.js",
    };
  }

  function seedBroken(): { configRoot: string; devicesPath: string } {
    const configRoot = path.join(tempHome, ".island-router");
    fs.mkdirSync(configRoot, { recursive: true, mode: 0o700 });
    const devicesPath = path.join(configRoot, "devices.json");
    fs.writeFileSync(devicesPath, BROKEN);
    return { configRoot, devicesPath };
  }

  it("Stop leaves the file untouched and exits without changing anything", async () => {
    const { configRoot, devicesPath } = seedBroken();
    const { store } = memoryStore();
    const h = scripted(["stop"]);

    const res = await runInstaller({ argv: [], isTty: true, configRoot, deps: deps(h, store) });

    expect(res.exitCode).toBe(1);
    expect(fs.readFileSync(devicesPath, "utf8")).toBe(BROKEN);
    expect(fs.readdirSync(configRoot)).toEqual(["devices.json"]);
    const log = h.logs.join("\n");
    expect(log).toContain(`Invalid device inventory '${devicesPath}'`);
    expect(log).toContain("Setup stopped. Nothing was changed.");
    expect(h.selects[0]?.values).toEqual(["backup", "stop"]);
  });

  it("Move aside keeps the old bytes in a backup and saves a fresh devices.json", async () => {
    const { configRoot, devicesPath } = seedBroken();
    const { store } = memoryStore();
    const h = scripted([
      "backup",
      "admin",
      "192.168.2.1",
      "22",
      "admin",
      "password",
      "First!1",
      "Primary",
      [],
      false,
      false,
    ]);

    const res = await runInstaller({ argv: [], isTty: true, configRoot, deps: deps(h, store) });

    expect(res.exitCode).toBe(0);
    expect(h.selects[0]?.initialValue).toBe("backup");
    const backups = fs.readdirSync(configRoot).filter((f) => f.startsWith("devices.json.corrupt-"));
    expect(backups).toHaveLength(1);
    expect(fs.readFileSync(path.join(configRoot, backups[0]!), "utf8")).toBe(BROKEN);

    const saved = JSON.parse(fs.readFileSync(devicesPath, "utf8")) as Array<{ id: string }>;
    expect(saved.map((d) => d.id)).toEqual(["admin"]);
    expect(h.logs.join("\n")).toContain(`Moved ${devicesPath} to ${path.join(configRoot, backups[0]!)}`);
  });
});

describe("the installer's router syslog push obeys read-only mode and is audited", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    configureAuditSink(() => {});
  });

  it("skips the push (no confirm, no SSH) when ISLAND_READ_ONLY is on", async () => {
    vi.stubEnv("ISLAND_READ_ONLY", "true");
    const configRoot = path.join(tempHome, ".island-router");
    // opt-in, existing receiver, no ETL, no topics, no advanced, receiver IP, Grafana URL
    const h = scripted([true, "existing", false, "", false, "192.168.2.50", ""]);
    const configureSyslog = vi.fn();
    const res = await runGrafanaStep(
      {
        prompts: h.adapter,
        exec: { exec: vi.fn() },
        fetch: vi.fn(),
        router: { testConnection: vi.fn(), configureSyslog },
        platform: "linux",
        detectLanIpv4: () => "192.168.2.50",
        serverEntrypoint: "/opt/island-router-mcp/build/server.js",
      } as unknown as InstallerDeps,
      {
        configRoot,
        envPath: path.join(configRoot, ".env"),
        routerVerified: true,
        device: { id: "edge", host: "192.0.2.1", port: 22, username: "admin", authMethod: "password" },
      },
    );
    expect(configureSyslog).not.toHaveBeenCalled();
    expect(h.confirms.some((c) => c.message.startsWith("Push syslog config"))).toBe(false);
    expect(res.syslogConfigured).toBe(false);
    expect(h.logs.join("\n")).toContain("ISLAND_READ_ONLY is on, so the router syslog push was skipped");
  });

  it("the default router adapter refuses the write before SSH and writes a denied audit record", async () => {
    vi.stubEnv("ISLAND_READ_ONLY", "1");
    const records: AuditRecord[] = [];
    configureAuditSink((line) => records.push(JSON.parse(line) as AuditRecord));
    const adapter = createDefaultRouterAdapter();
    await expect(
      adapter.configureSyslog(
        { id: "edge", host: "192.0.2.1", port: 22, username: "admin", authMethod: "password" },
        { serverIp: "192.168.2.50", port: 514, level: 5, protocol: "udp" },
        "hunter2",
      ),
    ).rejects.toBeInstanceOf(ReadOnlyModeError);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      surface: "installer",
      device_id: "edge",
      action: "set_syslog",
      status: "denied",
      params: { server_ip: "192.168.2.50", port: 514, level: 5, protocol: "udp" },
    });
    expect(JSON.stringify(records)).not.toContain("hunter2");
  });
});
