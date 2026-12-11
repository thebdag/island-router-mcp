import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runInstaller } from "../src/installer/index.js";
import type {
  ExecAdapter,
  FetchAdapter,
  PromptAdapter,
  RouterAdapter,
} from "../src/installer/prompts.js";
import {
  validatePortInput,
  validatePrivateKeyPathInput,
  validateRouterHostInput,
} from "../src/installer/steps/router.js";

const execFileAsync = promisify(execFile);
const CANCEL = Symbol("cancel");

interface ScriptedPromptHarness {
  adapter: PromptAdapter;
  logs: string[];
  spinnerEvents: string[];
}

function createScriptedPrompts(answers: Array<unknown>): ScriptedPromptHarness {
  let idx = 0;
  const logs: string[] = [];
  const spinnerEvents: string[] = [];

  const nextAnswer = <T>(validate?: (v: string) => string | Error | undefined): T => {
    if (idx >= answers.length) {
      throw new Error(`Scripted prompts exhausted at index ${idx}`);
    }
    const val = answers[idx++] as T;
    if (typeof val === "string" && validate) {
      const err = validate(val);
      if (err) {
        throw new Error(`Prompt validation rejected '${val}': ${err}`);
      }
    }
    return val;
  };

  const adapter: PromptAdapter = {
    text: async (opts) => nextAnswer<string | symbol>(opts.validate),
    password: async (opts) => nextAnswer<string | symbol>(opts.validate),
    confirm: async () => nextAnswer<boolean | symbol>(),
    select: async () => nextAnswer<any>(),
    multiselect: async () => nextAnswer<any>(),
    spinner: () => ({
      start: (msg) => spinnerEvents.push(`start:${msg}`),
      message: (msg) => spinnerEvents.push(`msg:${msg}`),
      stop: (msg, status) => {
        spinnerEvents.push(`stop:${status ?? "pass"}:${msg}`);
        logs.push(msg);
      },
    }),
    print: (line) => logs.push(line),
    info: (msg) => logs.push(msg),
    success: (msg) => logs.push(msg),
    warn: (msg) => logs.push(msg),
    error: (msg) => logs.push(msg),
    note: (msg, title) => logs.push(`${title ?? ""}\n${msg}`),
    isCancel: (v): v is symbol => v === CANCEL,
  };

  return { adapter, logs, spinnerEvents };
}

describe("guided installer end-to-end workflows", () => {
  let tempHome: string;
  let origHome: string | undefined;

  beforeEach(() => {
    origHome = process.env["HOME"];
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "island-workflow-test-"));
    process.env["HOME"] = tempHome;
  });

  afterEach(() => {
    if (origHome === undefined) {
      delete process.env["HOME"];
    } else {
      process.env["HOME"] = origHome;
    }
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("validates invalid router host, port, and key path before SSH (REQ-009)", () => {
    expect(validatePortInput("99999")).toContain("1 and 65535");
    expect(validatePortInput("abc")).toBeDefined();
    expect(validateRouterHostInput("999.1.1.1")).toContain("0–255");
    expect(validateRouterHostInput("bad;host")).toContain("metacharacters");
    expect(validatePrivateKeyPathInput("../../../../../../etc/passwd")).toBeDefined();

    expect(validatePortInput("22")).toBeUndefined();
    expect(validateRouterHostInput("192.168.2.1")).toBeUndefined();
    expect(validateRouterHostInput("router.local")).toBeUndefined();
    expect(validatePrivateKeyPathInput("~/.ssh/id_ed25519")).toBeUndefined();
  });

  it("completes full onboarding with Grafana declined — zero observability files, zero Docker/syslog writes, zero secret leaks (REQ-010, REQ-012, REQ-015, REQ-016)", async () => {
    const sentinel = "SENTINEL_SECRET_123!@^&";
    fs.mkdirSync(path.join(tempHome, ".cursor"), { recursive: true });

    const harness = createScriptedPrompts([
      // router step
      "island-edge-1",
      "192.168.2.1",
      "22",
      "admin",
      "password",
      sentinel,
      "Lab Island Router",
      // ai clients multiselect
      ["cursor"],
      // axi hooks confirm
      true,
      // grafana opt-in confirm (default skip)
      false,
    ]);

    const execSpy = vi.fn();
    const syslogSpy = vi.fn();
    const hooksSpy = vi.fn();
    const router: RouterAdapter = {
      testConnection: vi.fn().mockResolvedValue({
        firmware: "4.1",
        model: "IX2400",
        serialNumber: "ISL123",
        uptime: "1d",
        buildDate: "2026-01-01",
        hostname: "Island-GW",
        raw: "Island Router firmware version 4.1",
      }),
      configureSyslog: syslogSpy,
    };

    const stderrChunks: string[] = [];
    const res = await runInstaller({
      argv: [],
      isTty: true,
      configRoot: path.join(tempHome, ".island-router"),
      stderr: (c) => stderrChunks.push(c),
      deps: {
        prompts: harness.adapter,
        exec: { exec: execSpy },
        router,
        axiHooks: { installHooks: hooksSpy },
        homeDir: tempHome,
        caps: { isColor: false, isUnicode: true, columns: 100 },
        serverEntrypoint: "/opt/island-router-mcp/build/server.js",
      },
    });

    expect(res.exitCode).toBe(0);
    expect(res.summary?.router?.verified).toBe(true);
    expect(res.summary?.router?.firmware).toBe("4.1");
    expect(res.summary?.grafana?.mode).toBe("skipped");
    expect(hooksSpy).toHaveBeenCalledTimes(1);
    expect(execSpy).not.toHaveBeenCalled();
    expect(syslogSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(tempHome, ".island-router", "observability"))).toBe(false);

    // REQ-012: sentinel secret never leaked to stdout/stderr/spinner logs
    const allLogs = [...harness.logs, ...harness.spinnerEvents, ...stderrChunks].join("\n");
    expect(allLogs).not.toContain(sentinel);

    // .env stores single-quoted sentinel secret
    const envRaw = fs.readFileSync(path.join(tempHome, ".island-router", ".env"), "utf8");
    expect(envRaw).toContain(`ROUTER_PASS='${sentinel}'`);
  });

  it("deploys local Docker Grafana stack with traffic ETL, custom topics, health probes, and confirmed configSyslog push (REQ-017..REQ-022)", async () => {
    const sentinel = "SENTINEL_GRAFANA_99!";
    const harness = createScriptedPrompts([
      // router step
      "island-edge-1",
      "192.168.2.1",
      "22",
      "admin",
      "password",
      "RouterPass!1",
      "Primary",
      // ai clients
      [],
      // axi hooks
      false,
      // grafana opt-in
      true,
      // deployment mode
      "local",
      // traffic ETL toggle
      true,
      // custom topics
      "wireguard drops, guest vlan",
      // customize advanced syslog/retention
      false,
      // grafana password mode
      "custom",
      sentinel,
      // LAN IP for syslog
      "192.168.2.50",
      // confirm router syslog push
      true,
    ]);

    const execAdapter: ExecAdapter = {
      exec: vi.fn().mockResolvedValue({ stdout: "ok", stderr: "", exitCode: 0 }),
    };
    const fetchAdapter: FetchAdapter = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => "ready",
    });
    const syslogSpy = vi.fn().mockResolvedValue({
      configured: true,
      device_id: "island-edge-1",
      server_ip: "192.168.2.50",
      port: 1514,
      level: 6,
      level_name: "info",
      protocol: "udp",
      write_output: "OK",
      verified_config: { server: "192.168.2.50:1514", level: 6, protocol: "udp" },
    });

    const res = await runInstaller({
      argv: [],
      isTty: true,
      configRoot: path.join(tempHome, ".island-router"),
      healthTimeoutMs: 500,
      healthPollIntervalMs: 10,
      deps: {
        prompts: harness.adapter,
        exec: execAdapter,
        fetch: fetchAdapter,
        router: {
          testConnection: vi.fn().mockResolvedValue({
            firmware: "4.1",
            model: "IX2400",
            serialNumber: "",
            uptime: "",
            buildDate: "",
            hostname: "Island-GW",
            raw: "",
          }),
          configureSyslog: syslogSpy,
        },
        axiHooks: { installHooks: vi.fn() },
        homeDir: tempHome,
        caps: { isColor: false, isUnicode: true, columns: 100 },
        sleep: async () => {},
      },
    });

    expect(res.exitCode).toBe(0);
    expect(res.summary?.grafana?.mode).toBe("local-running");
    expect(res.summary?.grafana?.syslogConfigured).toBe(true);
    expect(syslogSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: "island-edge-1" }),
      { serverIp: "192.168.2.50", port: 1514, level: 6, protocol: "udp" },
      "RouterPass!1",
    );

    const obsDir = path.join(tempHome, ".island-router", "observability");
    expect(fs.existsSync(path.join(obsDir, "docker-compose.yml"))).toBe(true);
    expect(fs.existsSync(path.join(obsDir, "loki-config.yaml"))).toBe(true);
    expect(fs.existsSync(path.join(obsDir, "promtail-config.yaml"))).toBe(true);
    expect(
      fs.existsSync(path.join(obsDir, "grafana", "provisioning", "datasources", "loki.yaml")),
    ).toBe(true);
    const dash = JSON.parse(
      fs.readFileSync(
        path.join(obsDir, "grafana", "provisioning", "dashboards", "island-router-overview.json"),
        "utf8",
      ),
    ) as { panels: Array<{ title: string }> };
    expect(dash.panels.some((p) => p.title.includes("Network Traffic ETL"))).toBe(true);
    expect(dash.panels.some((p) => p.title === "Custom Priority: wireguard drops")).toBe(true);

    // Non-default Grafana password stored in isolated 0600 observability/.env and never leaked
    const obsEnvPath = path.join(obsDir, ".env");
    const obsEnvRaw = fs.readFileSync(obsEnvPath, "utf8");
    expect(obsEnvRaw).toContain(`GRAFANA_ADMIN_PASSWORD='${sentinel}'`);
    expect(obsEnvRaw).toContain(`GF_SECURITY_ADMIN_PASSWORD='${sentinel}'`);
    expect(obsEnvRaw).not.toContain("ROUTER_PASS");
    expect(obsEnvRaw).not.toContain("RouterPass!1");
    if (process.platform !== "win32") {
      expect(fs.statSync(obsEnvPath).mode & 0o777).toBe(0o600);
    }

    const rootEnvRaw = fs.readFileSync(path.join(tempHome, ".island-router", ".env"), "utf8");
    expect(rootEnvRaw).toContain("ROUTER_PASS='RouterPass!1'");
    expect(rootEnvRaw).not.toContain("GRAFANA_ADMIN_PASSWORD");
    expect(rootEnvRaw).not.toContain("GF_SECURITY_ADMIN_PASSWORD");

    const composeRaw = fs.readFileSync(path.join(obsDir, "docker-compose.yml"), "utf8");
    expect(composeRaw).toContain('"127.0.0.1:3100:3100"');
    expect(composeRaw).toContain('"127.0.0.1:3000:3000"');
    expect(composeRaw).toContain("- ./.env");
    expect(composeRaw).not.toContain("../.env");

    expect(harness.logs.join("\n")).not.toContain(sentinel);
  });

  it("degrades gracefully when Docker is unavailable during local Grafana setup (REQ-ERR-003)", async () => {
    const harness = createScriptedPrompts([
      "island-edge-1",
      "192.168.2.1",
      "22",
      "admin",
      "password",
      "RouterPass1",
      "Primary",
      [],
      false,
      true,
      "local",
      false,
      "",
      false,
      "generate",
      "192.168.2.50",
      false, // decline router syslog push
    ]);

    const syslogSpy = vi.fn();
    const res = await runInstaller({
      argv: [],
      isTty: true,
      configRoot: path.join(tempHome, ".island-router"),
      deps: {
        prompts: harness.adapter,
        exec: {
          exec: vi.fn().mockResolvedValue({
            stdout: "",
            stderr: "Cannot connect to the Docker daemon",
            exitCode: 1,
          }),
        },
        router: {
          testConnection: vi.fn().mockResolvedValue({
            firmware: "4.1",
            model: "",
            serialNumber: "",
            uptime: "",
            buildDate: "",
            hostname: "Router",
            raw: "",
          }),
          configureSyslog: syslogSpy,
        },
        axiHooks: { installHooks: vi.fn() },
        homeDir: tempHome,
        caps: { isColor: false, isUnicode: true, columns: 100 },
      },
    });

    expect(res.exitCode).toBe(0);
    expect(res.summary?.grafana?.mode).toBe("local-scaffolded");
    expect(syslogSpy).not.toHaveBeenCalled();
    expect(harness.logs.join("\n")).toContain("Scaffolded (Docker not running)");
    expect(harness.logs.join("\n")).toContain("docker compose up -d");
    expect(
      fs.existsSync(path.join(tempHome, ".island-router", "observability", "docker-compose.yml")),
    ).toBe(true);
  });

  it("handles SSH auth failure with 60-second rate-limit notice and Save Anyway recovery (REQ-ERR-002)", async () => {
    const secret = "SENTINEL_AUTH_FAIL!@";
    const harness = createScriptedPrompts([
      "island-edge-1",
      "192.168.2.1",
      "22",
      "admin",
      "password",
      secret,
      "Primary",
      "save_unverified",
      [],
      false,
      false,
    ]);

    const res = await runInstaller({
      argv: [],
      isTty: true,
      configRoot: path.join(tempHome, ".island-router"),
      deps: {
        prompts: harness.adapter,
        router: {
          testConnection: vi
            .fn()
            .mockRejectedValue(new Error(`All configured authentication methods failed (${secret})`)),
          configureSyslog: vi.fn(),
        },
        axiHooks: { installHooks: vi.fn() },
        homeDir: tempHome,
        caps: { isColor: false, isUnicode: true, columns: 100 },
      },
    });

    expect(res.exitCode).toBe(0);
    expect(res.summary?.router?.verified).toBe(false);
    const out = harness.logs.join("\n");
    expect(out).toContain("60-second SSH rate-limit");
    expect(out).not.toContain(secret);
    expect(fs.existsSync(path.join(tempHome, ".island-router", "devices.json"))).toBe(true);
  });

  it("supports connecting to an existing Grafana/syslog receiver and skips router writes when declined (REQ-017, REQ-019)", async () => {
    const harness = createScriptedPrompts([
      "island-edge-1",
      "192.168.2.1",
      "22",
      "admin",
      "password",
      "RouterPass1",
      "Primary",
      [],
      false,
      true, // enable grafana
      "existing", // existing receiver mode
      false, // no traffic ETL
      "wan failover", // custom topic
      false, // default port 514 / level 6
      "192.168.2.75", // existing syslog receiver IP
      "http://192.168.2.75:3000", // existing Grafana URL
      false, // decline router syslog push
    ]);

    const execSpy = vi.fn();
    const syslogSpy = vi.fn();
    const res = await runInstaller({
      argv: [],
      isTty: true,
      configRoot: path.join(tempHome, ".island-router"),
      deps: {
        prompts: harness.adapter,
        exec: { exec: execSpy },
        router: {
          testConnection: vi.fn().mockResolvedValue({
            firmware: "4.1",
            model: "",
            serialNumber: "",
            uptime: "",
            buildDate: "",
            hostname: "Island-GW",
            raw: "",
          }),
          configureSyslog: syslogSpy,
        },
        axiHooks: { installHooks: vi.fn() },
        homeDir: tempHome,
        caps: { isColor: false, isUnicode: true, columns: 100 },
      },
    });

    expect(res.exitCode).toBe(0);
    expect(res.summary?.grafana?.mode).toBe("existing");
    expect(res.summary?.grafana?.url).toBe("http://192.168.2.75:3000");
    expect(res.summary?.grafana?.syslogConfigured).toBe(false);
    expect(execSpy).not.toHaveBeenCalled();
    expect(syslogSpy).not.toHaveBeenCalled();
    expect(
      fs.existsSync(
        path.join(tempHome, ".island-router", "observability", "island-router-overview.json"),
      ),
    ).toBe(true);
  });

  it("reports initiated external side effects when cancelled after docker compose starts (REQ-008 exception)", async () => {
    const harness = createScriptedPrompts([
      "island-edge-1",
      "192.168.2.1",
      "22",
      "admin",
      "password",
      "RouterPass1",
      "Primary",
      [],
      false,
      true,
      "local",
      false,
      "",
      false,
      "generate",
      CANCEL, // cancel at LAN IP prompt after docker compose up -d already ran
    ]);

    const res = await runInstaller({
      argv: [],
      isTty: true,
      configRoot: path.join(tempHome, ".island-router"),
      healthTimeoutMs: 200,
      healthPollIntervalMs: 10,
      deps: {
        prompts: harness.adapter,
        exec: { exec: vi.fn().mockResolvedValue({ stdout: "ok", stderr: "", exitCode: 0 }) },
        fetch: vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => "ok" }),
        router: {
          testConnection: vi.fn().mockResolvedValue({
            firmware: "4.1",
            model: "",
            serialNumber: "",
            uptime: "",
            buildDate: "",
            hostname: "Router",
            raw: "",
          }),
          configureSyslog: vi.fn(),
        },
        axiHooks: { installHooks: vi.fn() },
        homeDir: tempHome,
        caps: { isColor: false, isUnicode: true, columns: 100 },
        sleep: async () => {},
      },
    });

    expect(res.exitCode).toBe(130);
    expect(res.cancelled).toBe(true);
    expect(harness.logs.join(" ").replace(/\s+/g, " ")).toContain("already initiated");
  });

  it("exits with code 130 on prompt cancellation without leaving partial state (REQ-008)", async () => {
    const harness = createScriptedPrompts(["island-edge-1", CANCEL]);
    const configRoot = path.join(tempHome, ".island-router");

    const res = await runInstaller({
      argv: [],
      isTty: true,
      configRoot,
      deps: {
        prompts: harness.adapter,
        homeDir: tempHome,
        caps: { isColor: false, isUnicode: true, columns: 100 },
      },
    });

    expect(res.exitCode).toBe(130);
    expect(res.cancelled).toBe(true);
    expect(fs.existsSync(path.join(configRoot, "devices.json"))).toBe(false);
    expect(fs.existsSync(path.join(configRoot, ".env"))).toBe(false);
  });

  it("detects existing configuration on re-run and updates idempotently (REQ-NFR-002)", async () => {
    const configRoot = path.join(tempHome, ".island-router");
    const firstHarness = createScriptedPrompts([
      "island-edge-1",
      "192.168.2.1",
      "22",
      "admin",
      "password",
      "FirstPass!1",
      "Primary",
      [],
      false,
      false,
    ]);
    const mockRouter: RouterAdapter = {
      testConnection: vi.fn().mockResolvedValue({
        firmware: "4.1",
        model: "",
        serialNumber: "",
        uptime: "",
        buildDate: "",
        hostname: "Router",
        raw: "",
      }),
      configureSyslog: vi.fn(),
    };

    const run1 = await runInstaller({
      argv: [],
      isTty: true,
      configRoot,
      deps: {
        prompts: firstHarness.adapter,
        router: mockRouter,
        axiHooks: { installHooks: vi.fn() },
        homeDir: tempHome,
        caps: { isColor: false, isUnicode: true, columns: 100 },
      },
    });
    expect(run1.exitCode).toBe(0);

    // Re-run selects "update_router"
    const secondHarness = createScriptedPrompts([
      "update_router",
      "island-edge-1",
      "192.168.2.1",
      "22",
      "admin",
      "password",
      "SecondPass!2",
      "Primary",
    ]);

    const run2 = await runInstaller({
      argv: [],
      isTty: true,
      configRoot,
      deps: {
        prompts: secondHarness.adapter,
        router: mockRouter,
        axiHooks: { installHooks: vi.fn() },
        homeDir: tempHome,
        caps: { isColor: false, isUnicode: true, columns: 100 },
      },
    });
    expect(run2.exitCode).toBe(0);

    const devices = JSON.parse(
      fs.readFileSync(path.join(configRoot, "devices.json"), "utf8"),
    ) as unknown[];
    expect(devices).toHaveLength(1);
    const envLines = fs
      .readFileSync(path.join(configRoot, ".env"), "utf8")
      .trim()
      .split("\n");
    expect(envLines.filter((l) => l.startsWith("ROUTER_PASS="))).toEqual([
      "ROUTER_PASS='SecondPass!2'",
    ]);
  });

  it("stores the router password in the OS keychain, migrates old .env passwords, and lets re-runs keep it", async () => {
    const configRoot = path.join(tempHome, ".island-router");
    const keychain = new Map<string, string>();
    const secrets = {
      label: "Test Keychain",
      get: async (a: string) => keychain.get(a),
      set: async (a: string, s: string) => {
        keychain.set(a, s);
      },
      delete: async (a: string) => {
        keychain.delete(a);
      },
    };
    const mockRouter: RouterAdapter = {
      testConnection: vi.fn().mockResolvedValue({
        firmware: "4.1",
        model: "",
        serialNumber: "",
        uptime: "",
        buildDate: "",
        hostname: "Router",
        raw: "",
      }),
      configureSyslog: vi.fn(),
    };
    const baseDeps = {
      router: mockRouter,
      axiHooks: { installHooks: vi.fn() },
      homeDir: tempHome,
      caps: { isColor: false, isUnicode: true, columns: 100 },
      secrets,
    };

    // Simulate an older install that kept the password in plain text
    fs.mkdirSync(configRoot, { recursive: true });
    fs.writeFileSync(
      path.join(configRoot, "devices.json"),
      JSON.stringify([
        { id: "island-edge-1", host: "192.168.2.1", port: 22, username: "admin", authMethod: "password" },
      ]),
    );
    fs.writeFileSync(path.join(configRoot, ".env"), "ROUTER_IP=192.168.2.1\nROUTER_PASS='Legacy!Pass'\n");

    // Re-run "update_router" and press Enter at the password prompt to keep the saved one
    const harness = createScriptedPrompts([
      "update_router",
      "island-edge-1",
      "192.168.2.1",
      "22",
      "admin",
      "password",
      "",
      "Primary",
    ]);
    const run = await runInstaller({
      argv: [],
      isTty: true,
      configRoot,
      deps: { ...baseDeps, prompts: harness.adapter },
    });

    expect(run.exitCode).toBe(0);
    expect(mockRouter.testConnection).toHaveBeenCalledWith(expect.anything(), "Legacy!Pass");
    expect(keychain.get("router:island-edge-1")).toBe("Legacy!Pass");
    expect(run.summary?.router?.passwordStore).toBe("Test Keychain");
    const envRaw = fs.readFileSync(path.join(configRoot, ".env"), "utf8");
    expect(envRaw).not.toContain("ROUTER_PASS");
    expect(harness.logs.join("\n")).toContain("Moved the saved router password");
    expect(harness.logs.join("\n")).not.toContain("Legacy!Pass");

    // Fresh reset also clears the keychain entry
    const resetHarness = createScriptedPrompts([
      "fresh_reset",
      "island-edge-1",
      "192.168.2.1",
      "22",
      "admin",
      "key",
      "~/.ssh/id_ed25519",
      "Primary",
      [],
      false,
      false,
    ]);
    const reset = await runInstaller({
      argv: [],
      isTty: true,
      configRoot,
      deps: { ...baseDeps, prompts: resetHarness.adapter },
    });
    expect(reset.exitCode).toBe(0);
    expect(keychain.size).toBe(0);
  });

  it("supports non-TTY --help / --version (exit 0) and fast-fails piped stdin with exit 2 (REQ-NFR-001, REQ-NFR-004, REQ-ERR-001)", async () => {
    const installBin = path.resolve("build/cli/install.js");
    if (!fs.existsSync(installBin)) {
      throw new Error("Run `npm run build` before running subprocess installer tests");
    }

    const helpStart = Date.now();
    const helpRes = await execFileAsync(process.execPath, [installBin, "--help"]);
    const helpElapsed = Date.now() - helpStart;
    expect(helpRes.stdout).toContain("island-router-mcp");
    expect(helpElapsed).toBeLessThanOrEqual(1500);

    const verRes = await execFileAsync(process.execPath, [installBin, "--version"]);
    expect(verRes.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);

    // Piped non-TTY invocation must fail fast with exit code 2
    const nonTtyStart = Date.now();
    let exitCode: number | undefined;
    let stderr = "";
    try {
      await execFileAsync(process.execPath, [installBin]);
    } catch (err: unknown) {
      const e = err as { code?: number; stderr?: string };
      exitCode = e.code;
      stderr = e.stderr ?? "";
    }
    const nonTtyElapsed = Date.now() - nonTtyStart;
    expect(exitCode).toBe(2);
    expect(nonTtyElapsed).toBeLessThanOrEqual(500);
    expect(stderr).toContain("ISLAND_DEVICE_INVENTORY");
    expect(stderr).toContain("ROUTER_IP");
    expect(stderr).toContain("ROUTER_PASS");
  });

  it("keeps island-axi non-interactive when run headless (REQ-003)", async () => {
    const axiBin = path.resolve("build/cli/island-axi.js");
    const res = await execFileAsync(process.execPath, [axiBin, "devices"], {
      env: { ...process.env, HOME: tempHome },
      timeout: 5000,
    });
    expect(res.stdout).toBeTruthy();
    expect(res.stderr).not.toMatch(/posthog/i);
  });

  it("contains zero PostHog references or dependencies across src/ and package.json (REQ-NFR-005)", () => {
    const pkgRaw = fs.readFileSync(path.resolve("package.json"), "utf8");
    expect(pkgRaw.toLowerCase()).not.toContain("posthog");
    expect(pkgRaw).not.toContain("@opentelemetry/");

    const walk = (dir: string): string[] => {
      const found: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          found.push(...walk(full));
        } else if (entry.isFile() && full.endsWith(".ts")) {
          found.push(full);
        }
      }
      return found;
    };

    for (const file of walk(path.resolve("src"))) {
      const content = fs.readFileSync(file, "utf8");
      expect(content.toLowerCase(), `PostHog found in ${file}`).not.toContain("posthog");
    }
  });
});
