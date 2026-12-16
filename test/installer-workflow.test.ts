import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatCancelNote, formatNonTtyError, runInstaller } from "../src/installer/index.js";
import type {
  ExecAdapter,
  FetchAdapter,
  InstallerDeps,
  PromptAdapter,
  RouterAdapter,
} from "../src/installer/prompts.js";
import {
  runRouterStep,
  validatePortInput,
  validatePrivateKeyPathInput,
  validateRouterHostInput,
} from "../src/installer/steps/router.js";
import { answerReadLoginPrompt, isReadLoginPrompt, READ_LOGIN_YES } from "./helpers/readLoginPrompt.js";

const execFileAsync = promisify(execFile);
const CANCEL = Symbol("cancel");
const TEST_CAPS = { isColor: false, isUnicode: true, columns: 100 };

/** What a fake router reports for `show version`. */
function routerInfo(hostname: string, model = "") {
  return { firmware: "4.1", model, serialNumber: "", uptime: "", buildDate: "", hostname, raw: "" };
}

/** island-axi hook install that succeeds for every agent. */
function fakeAxiHooks() {
  return { installHooks: vi.fn(() => ({ claude: true, codex: true, opencode: true, errors: [] })) };
}

/** A router that answers `show version` and records syslog writes on `configureSyslog`. */
function fakeRouter(hostname = "Router", configureSyslog = vi.fn(), model = ""): RouterAdapter {
  return { testConnection: vi.fn().mockResolvedValue(routerInfo(hostname, model)), configureSyslog };
}

/** In-memory OS keychain. */
function fakeKeychain() {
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
  return { keychain, secrets };
}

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
    confirm: async (opts) => {
      if (isReadLoginPrompt(opts.message)) {
        const answer = answerReadLoginPrompt(answers, idx);
        if (answer.consumed) idx += 1;
        return answer.value;
      }
      return nextAnswer<boolean | symbol>();
    },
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
    const hooksSpy = vi.fn(() => ({ claude: true, codex: true, opencode: true, errors: [] }));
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
        caps: TEST_CAPS,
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
        router: fakeRouter("Island-GW", syslogSpy, "IX2400"),
        axiHooks: fakeAxiHooks(),
        homeDir: tempHome,
        caps: TEST_CAPS,
        sleep: async () => {},
      },
    });

    expect(res.exitCode).toBe(0);
    expect(res.summary?.grafana?.mode).toBe("local-running");
    expect(res.summary?.grafana?.syslogConfigured).toBe(true);
    expect(syslogSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: "island-edge-1" }),
      { serverIp: "192.168.2.50", port: 1514, level: 5, protocol: "udp" },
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

  describe("honest local Grafana summary (F14)", () => {
    const runLocalGrafana = async (opts: {
      fetchStatus: number;
      composeUpExit: number;
      syslogResult?: unknown;
    }) => {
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
        true,
      ]);
      const exec = vi.fn(async (_cmd: string, args: string[]) => {
        const isUp = args[0] === "compose" && args[1] === "up";
        return { stdout: "", stderr: isUp ? "boom" : "", exitCode: isUp ? opts.composeUpExit : 0 };
      });
      const res = await runInstaller({
        argv: [],
        isTty: true,
        configRoot: path.join(tempHome, ".island-router"),
        healthTimeoutMs: 10,
        healthPollIntervalMs: 5,
        deps: {
          prompts: harness.adapter,
          exec: { exec },
          fetch: vi.fn().mockResolvedValue({
            ok: opts.fetchStatus === 200,
            status: opts.fetchStatus,
            text: async () => "",
          }),
          router: fakeRouter(
            "Router",
            vi.fn().mockResolvedValue(
              opts.syslogResult ?? {
                configured: true,
                verified: true,
                server_ip: "192.168.2.50",
                level: 6,
              },
            ),
          ),
          axiHooks: fakeAxiHooks(),
          homeDir: tempHome,
          caps: TEST_CAPS,
          sleep: async () => {},
        },
      });
      return { res, harness };
    };

    it("does not claim Running when the health probes fail", async () => {
      const { res, harness } = await runLocalGrafana({ fetchStatus: 503, composeUpExit: 0 });
      expect(res.exitCode).toBe(0);
      expect(res.summary?.grafana?.healthy).toBe(false);
      const out = harness.logs.join("\n");
      expect(out).toContain("health checks still pending");
      expect(out).toContain("docker compose ps");
      expect(out).not.toContain("Running at");
      // The card wraps long paths, so check the path itself rather than the whole phrase.
      expect(out).toContain(path.join(tempHome, ".island-router", "observability", ".env"));
      expect(out).not.toContain("(password in .env)");
    });

    it("names the real reason when docker compose up fails", async () => {
      const { res, harness } = await runLocalGrafana({ fetchStatus: 200, composeUpExit: 1 });
      expect(res.summary?.grafana?.scaffoldReason).toBe("compose-failed");
      const out = harness.logs.join("\n");
      expect(out).toContain("docker compose up failed");
      expect(out).not.toContain("Docker not running");
    });

    it("warns, and does not claim success, when the router does not confirm the push", async () => {
      const { res, harness } = await runLocalGrafana({
        fetchStatus: 200,
        composeUpExit: 0,
        syslogResult: { configured: null, verified: false, level: 6, warning: "the router does not show a syslog server." },
      });
      expect(res.summary?.grafana?.syslogConfigured).toBeNull();
      expect(res.summary?.grafana?.healthy).toBe(true);
      expect(harness.spinnerEvents.some((e) => e.startsWith("stop:warn:") && e.includes("does not show a syslog server"))).toBe(true);
      const out = harness.logs.join("\n");
      expect(out).toContain("not confirmed");
      expect(out).not.toContain("not pushed to router");
    });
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
        router: fakeRouter("Router", syslogSpy),
        axiHooks: fakeAxiHooks(),
        homeDir: tempHome,
        caps: TEST_CAPS,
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
        axiHooks: fakeAxiHooks(),
        homeDir: tempHome,
        caps: TEST_CAPS,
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
        router: fakeRouter("Island-GW", syslogSpy),
        axiHooks: fakeAxiHooks(),
        homeDir: tempHome,
        caps: TEST_CAPS,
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
        router: fakeRouter("Router"),
        axiHooks: fakeAxiHooks(),
        homeDir: tempHome,
        caps: TEST_CAPS,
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
        caps: TEST_CAPS,
      },
    });

    expect(res.exitCode).toBe(130);
    expect(res.cancelled).toBe(true);
    expect(fs.existsSync(path.join(configRoot, "devices.json"))).toBe(false);
    expect(fs.existsSync(path.join(configRoot, ".env"))).toBe(false);
  });

  it("lists what was already changed when cancelled, and says so when nothing was (F8)", async () => {
    const configRoot = path.join(tempHome, ".island-router");
    const routerDeps = {
      router: fakeRouter("Router"),
      axiHooks: fakeAxiHooks(),
      homeDir: tempHome,
      caps: TEST_CAPS,
    };

    // 1. Cancel at the AI-host multiselect, after the router settings were saved.
    const h1 = createScriptedPrompts([
      "island-edge-1",
      "192.168.2.1",
      "22",
      "admin",
      "password",
      "Pass!1",
      "Primary",
      CANCEL,
    ]);
    const r1 = await runInstaller({
      argv: [],
      isTty: true,
      configRoot,
      deps: { ...routerDeps, prompts: h1.adapter },
    });
    expect(r1.exitCode).toBe(130);
    const note1 = h1.logs[h1.logs.length - 1]!;
    expect(note1).toContain("These changes were already made");
    expect(note1).toContain("Saved router settings to");
    expect(h1.logs.join("\n")).not.toContain("Nothing was changed");
    expect(h1.logs.join("\n")).not.toContain("No partial configuration changes");
    expect(formatCancelNote()).toContain("Saved router settings");

    // 2. Fresh reset (confirmed), then cancel at the first router prompt: the wipe is
    //    deferred until the new router settings are saved, so nothing was deleted yet.
    const h2 = createScriptedPrompts(["fresh_reset", true, CANCEL]);
    const r2 = await runInstaller({
      argv: [],
      isTty: true,
      configRoot,
      deps: { ...routerDeps, prompts: h2.adapter },
    });
    expect(r2.exitCode).toBe(130);
    expect(h2.logs[h2.logs.length - 1]).toContain("Nothing was changed.");
    expect(fs.existsSync(path.join(configRoot, "devices.json"))).toBe(true);
    expect(fs.existsSync(path.join(configRoot, ".env"))).toBe(true);

    // 3. Cancel at the very first prompt.
    const h3 = createScriptedPrompts([CANCEL]);
    const r3 = await runInstaller({
      argv: [],
      isTty: true,
      configRoot: path.join(tempHome, "other-root"),
      deps: { ...routerDeps, prompts: h3.adapter },
    });
    expect(r3.exitCode).toBe(130);
    expect(h3.logs[h3.logs.length - 1]).toContain("Nothing was changed.");
    expect(formatCancelNote()).toBe("Setup cancelled. Nothing was changed.");
  });

  it("lists devices.json in the cancel note while the keychain write is still pending", async () => {
    const configRoot = path.join(tempHome, ".island-router");
    const { keychain, secrets } = fakeKeychain();
    let noteDuringKeychainWrite = "";
    const harness = createScriptedPrompts([
      "island-edge-1",
      "192.168.2.1",
      "22",
      "admin",
      "password",
      "Pass!1",
      "Primary",
      CANCEL,
    ]);
    const res = await runInstaller({
      argv: [],
      isTty: true,
      configRoot,
      deps: {
        prompts: harness.adapter,
        router: fakeRouter(),
        homeDir: tempHome,
        caps: TEST_CAPS,
        secrets: {
          ...secrets,
          // A Ctrl+C here would print the cancel note: capture what it would say.
          set: async (a: string, s: string) => {
            noteDuringKeychainWrite = formatCancelNote();
            await secrets.set(a, s);
          },
        },
      },
    });

    expect(res.exitCode).toBe(130);
    expect(keychain.get("router:island-edge-1")).toBe("Pass!1");
    expect(noteDuringKeychainWrite).toContain(
      `Saved router settings to ${path.join(configRoot, "devices.json")}`,
    );
    expect(formatCancelNote()).toContain("Saved the router password to the Test Keychain");
    expect(formatCancelNote()).toContain(`Saved router settings to ${path.join(configRoot, ".env")}`);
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
    const mockRouter = fakeRouter("Router");

    const run1 = await runInstaller({
      argv: [],
      isTty: true,
      configRoot,
      deps: {
        prompts: firstHarness.adapter,
        router: mockRouter,
        axiHooks: fakeAxiHooks(),
        homeDir: tempHome,
        caps: TEST_CAPS,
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
        axiHooks: fakeAxiHooks(),
        homeDir: tempHome,
        caps: TEST_CAPS,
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

  it("does not call the router 'Saved (unverified)' when the router step was skipped (F14)", async () => {
    const configRoot = path.join(tempHome, ".island-router");
    fs.mkdirSync(configRoot, { recursive: true });
    fs.writeFileSync(
      path.join(configRoot, "devices.json"),
      JSON.stringify([
        { id: "island-edge-1", host: "192.168.2.1", port: 22, username: "admin", authMethod: "password" },
      ]),
    );
    const testConnection = vi.fn();
    const harness = createScriptedPrompts(["rewire_clients", [], false]);
    const res = await runInstaller({
      argv: [],
      isTty: true,
      configRoot,
      deps: {
        prompts: harness.adapter,
        router: { testConnection, configureSyslog: vi.fn() },
        axiHooks: fakeAxiHooks(),
        homeDir: tempHome,
        caps: TEST_CAPS,
      },
    });

    expect(res.exitCode).toBe(0);
    expect(testConnection).not.toHaveBeenCalled();
    expect(res.summary?.router?.verified).toBeUndefined();
    const out = harness.logs.join("\n");
    expect(out).toContain("not re-checked this run");
    expect(out).not.toContain("Saved (unverified)");
  });

  it("stores the router password in the OS keychain, migrates old .env passwords, and lets re-runs keep it", async () => {
    const configRoot = path.join(tempHome, ".island-router");
    const { keychain, secrets } = fakeKeychain();
    const mockRouter = fakeRouter("Router");
    const baseDeps = {
      router: mockRouter,
      axiHooks: fakeAxiHooks(),
      homeDir: tempHome,
      caps: TEST_CAPS,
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
      true, // confirm the reset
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

  it("saves an optional read-only login for reads and removes it when declined", async () => {
    const configRoot = path.join(tempHome, ".island-router");
    const { keychain, secrets } = fakeKeychain();
    const mockRouter = fakeRouter("Router");
    const baseDeps = { router: mockRouter, axiHooks: fakeAxiHooks(), homeDir: tempHome, caps: TEST_CAPS, secrets };
    const routerAnswers = ["island-edge-1", "192.168.2.1", "22", "admin", "password", "Admin!Pass", "Primary"];

    // First run: say yes to the read-only login.
    const first = createScriptedPrompts([...routerAnswers, READ_LOGIN_YES, "user", "Read!Pass", [], false, false]);
    const run1 = await runInstaller({ argv: [], isTty: true, configRoot, deps: { ...baseDeps, prompts: first.adapter } });
    expect(run1.exitCode).toBe(0);
    expect(mockRouter.testConnection).toHaveBeenLastCalledWith(
      expect.objectContaining({ username: "user", loginRole: "read", host: "192.168.2.1" }),
      "Read!Pass",
    );
    expect(keychain.get("router:island-edge-1")).toBe("Admin!Pass");
    expect(keychain.get("router:island-edge-1:read")).toBe("Read!Pass");
    const devices1 = JSON.parse(fs.readFileSync(path.join(configRoot, "devices.json"), "utf8"));
    expect(devices1[0].readOnlyLogin).toEqual({ username: "user", authMethod: "password" });
    expect(devices1[0].username).toBe("admin");
    const env1 = fs.readFileSync(path.join(configRoot, ".env"), "utf8");
    expect(env1).not.toContain("Read!Pass");
    expect(first.logs.join("\n")).not.toContain("Read!Pass");

    // Re-run: keep it, pressing Enter to reuse the saved read-only password.
    const second = createScriptedPrompts(["update_router", ...routerAnswers, READ_LOGIN_YES, "user", ""]);
    const run2 = await runInstaller({ argv: [], isTty: true, configRoot, deps: { ...baseDeps, prompts: second.adapter } });
    expect(run2.exitCode).toBe(0);
    expect(mockRouter.testConnection).toHaveBeenLastCalledWith(expect.objectContaining({ loginRole: "read" }), "Read!Pass");

    // Re-run: decline it; reads go back to the admin login.
    const third = createScriptedPrompts(["update_router", ...routerAnswers]);
    const run3 = await runInstaller({ argv: [], isTty: true, configRoot, deps: { ...baseDeps, prompts: third.adapter } });
    expect(run3.exitCode).toBe(0);
    const devices3 = JSON.parse(fs.readFileSync(path.join(configRoot, "devices.json"), "utf8"));
    expect(devices3[0].readOnlyLogin).toBeUndefined();
    expect(keychain.has("router:island-edge-1:read")).toBe(false);
    expect(keychain.get("router:island-edge-1")).toBe("Admin!Pass");
  });

  it("a failing read-only login can be skipped without saving it or leaking its password", async () => {
    const configRoot = path.join(tempHome, ".island-router");
    const { keychain, secrets } = fakeKeychain();
    const testConnection = vi
      .fn()
      .mockResolvedValueOnce(routerInfo("Router"))
      .mockRejectedValueOnce(new Error("All configured authentication methods failed (tried Bad!Read)"));
    const harness = createScriptedPrompts([
      "island-edge-1", "192.168.2.1", "22", "admin", "password", "Admin!Pass", "Primary",
      READ_LOGIN_YES, "user", "Bad!Read",
      "skip",
      [], false, false,
    ]);
    const run = await runInstaller({
      argv: [],
      isTty: true,
      configRoot,
      deps: {
        router: { testConnection, configureSyslog: vi.fn() },
        axiHooks: fakeAxiHooks(),
        homeDir: tempHome,
        caps: TEST_CAPS,
        secrets,
        prompts: harness.adapter,
      },
    });
    expect(run.exitCode).toBe(0);
    const devices = JSON.parse(fs.readFileSync(path.join(configRoot, "devices.json"), "utf8"));
    expect(devices[0].readOnlyLogin).toBeUndefined();
    expect(keychain.has("router:island-edge-1:read")).toBe(false);
    const output = [...harness.logs, ...harness.spinnerEvents].join("\n");
    expect(output).toContain("Read-only login check failed");
    expect(output).not.toContain("Bad!Read");
  });

  it("tells the operator how to point island-axi at a custom config directory", async () => {
    const harness = createScriptedPrompts([
      "island-edge-1",
      "192.168.2.1",
      "22",
      "admin",
      "password",
      "Pass!1",
      "Primary",
      [],
      false,
      false,
    ]);
    const customRoot = path.join(tempHome, "custom");
    const res = await runInstaller({
      argv: [],
      isTty: true,
      configRoot: customRoot,
      deps: {
        prompts: harness.adapter,
        router: fakeRouter("Router"),
        axiHooks: fakeAxiHooks(),
        homeDir: tempHome,
        platform: "linux",
        caps: TEST_CAPS,
      },
    });

    expect(res.exitCode).toBe(0);
    expect(res.summary?.nextCommands[0]).toMatch(/^export ISLAND_DEVICE_INVENTORY=/);
    expect(res.summary?.nextCommands[0]).toContain(path.join(customRoot, "devices.json"));
    expect(harness.logs.join("\n")).toContain("island-axi reads ~/.island-router unless told otherwise");
  });

  it("prints island-axi commands that work for both npx and global installs (F7)", async () => {
    const NPX_ENTRY = "/home/op/.npm/_npx/abc/node_modules/island-router-mcp/build/server.js";
    const GLOBAL_ENTRY = "/opt/island-router-mcp/build/server.js";

    const run = async (serverEntrypoint: string, npx: boolean) => {
      const harness = createScriptedPrompts([
        "island-edge-1",
        "192.168.2.1",
        "22",
        "admin",
        "password",
        "Pass!1",
        "Primary",
        [],
        // hooks confirm is skipped under npx
        ...(npx ? [] : [false]),
        false,
      ]);
      return runInstaller({
        argv: [],
        isTty: true,
        configRoot: path.join(tempHome, ".island-router"),
        deps: {
          prompts: harness.adapter,
          router: fakeRouter("Router"),
          axiHooks: fakeAxiHooks(),
          homeDir: tempHome,
          caps: TEST_CAPS,
          serverEntrypoint,
        },
      });
    };

    const viaNpx = await run(NPX_ENTRY, true);
    expect(viaNpx.exitCode).toBe(0);
    expect(viaNpx.summary?.nextCommands).toContain("npx -y -p island-router-mcp island-axi status");

    fs.rmSync(path.join(tempHome, ".island-router"), { recursive: true, force: true });
    const viaGlobal = await run(GLOBAL_ENTRY, false);
    expect(viaGlobal.exitCode).toBe(0);
    expect(viaGlobal.summary?.nextCommands).toContain("island-axi status");

    expect(formatNonTtyError("/x/_npx/y/build/server.js")).toContain(
      "npx -y -p island-router-mcp island-axi status",
    );
    expect(formatNonTtyError("/opt/island-router-mcp/build/server.js")).toContain("  island-axi status");
  });

  it("warns when ROUTER_PASS in the shell would override the keychain password (F17)", async () => {
    const { keychain, secrets } = fakeKeychain();
    const harness = createScriptedPrompts([
      "island-edge-1",
      "192.168.2.1",
      "22",
      "admin",
      "password",
      "Pass!1",
      "Primary",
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
        router: fakeRouter("Router"),
        axiHooks: fakeAxiHooks(),
        homeDir: tempHome,
        caps: TEST_CAPS,
        env: { ROUTER_PASS: "stale" },
        secrets,
      },
    });

    expect(res.exitCode).toBe(0);
    expect(keychain.get("router:island-edge-1")).toBe("Pass!1");
    const out = harness.logs.join("\n");
    expect(out).toContain("ROUTER_PASS is set in this shell");
    expect(out).not.toContain("stale");
  });

  it("keeps a pinned host key fingerprint only while the router address is unchanged", async () => {
    const versionInfo = routerInfo("Router");
    const existing = {
      id: "island-edge-1",
      host: "192.168.2.1",
      port: 22,
      username: "admin",
      authMethod: "password" as const,
      hostKeyFingerprint: "SHA256:abc",
    };

    const runWith = async (host: string) => {
      const harness = createScriptedPrompts([
        "island-edge-1",
        host,
        "22",
        "admin",
        "password",
        "Pass!1",
        "Primary",
      ]);
      const testConnection = vi.fn().mockResolvedValue(versionInfo);
      const res = await runRouterStep(
        {
          prompts: harness.adapter,
          router: { testConnection, configureSyslog: vi.fn() },
          secrets: undefined,
        } as unknown as InstallerDeps,
        existing,
      );
      return { res, testConnection };
    };

    const same = await runWith("192.168.2.1");
    expect(same.res.device.hostKeyFingerprint).toBe("SHA256:abc");
    expect(same.testConnection.mock.calls[0]![0].hostKeyFingerprint).toBe("SHA256:abc");

    const moved = await runWith("192.168.9.1");
    expect(moved.res.device.hostKeyFingerprint).toBeUndefined();
    expect(moved.testConnection.mock.calls[0]![0].hostKeyFingerprint).toBeUndefined();
  });

  it("fails loudly on unknown CLI flags and still accepts --version (F16)", async () => {
    const errChunks: string[] = [];
    const bogus = await runInstaller({
      argv: ["--bogus"],
      isTty: true,
      stderr: (c) => errChunks.push(c),
    });
    expect(bogus.exitCode).toBe(2);
    expect(errChunks.join("")).toContain("Unknown option: --bogus");
    expect(errChunks.join("")).toContain("npx island-router-mcp --help");

    const outChunks: string[] = [];
    const version = await runInstaller({
      argv: ["--version"],
      isTty: true,
      stdout: (c) => outChunks.push(c),
    });
    expect(version.exitCode).toBe(0);
    expect(outChunks.join("")).toMatch(/\d+\.\d+\.\d+/);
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
