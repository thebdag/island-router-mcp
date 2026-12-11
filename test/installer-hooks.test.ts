import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axiCommand, isTransientNpxPath } from "../src/installer/axiCommand.js";
import {
  createDefaultAxiHooksAdapter,
  type InstallerDeps,
  type PromptAdapter,
} from "../src/installer/prompts.js";
import { runAxiHooksStep } from "../src/installer/steps/axiHooks.js";

const ENV_KEYS = ["HOME", "CODEX_HOME", "XDG_CONFIG_HOME"] as const;

function makeDeps(
  serverEntrypoint: string,
  installHooks: ReturnType<typeof vi.fn>,
  confirmAnswer: boolean,
) {
  const logs: string[] = [];
  const confirm = vi.fn(async () => confirmAnswer);
  const prompts = {
    confirm,
    spinner: () => ({
      start: () => undefined,
      message: () => undefined,
      stop: (msg: string, status?: string) => logs.push(`stop:${status ?? "pass"}:${msg}`),
    }),
    info: (m: string) => logs.push(m),
    warn: (m: string) => logs.push(m),
    isCancel: () => false,
  } as unknown as PromptAdapter;
  const deps = {
    prompts,
    axiHooks: { installHooks },
    serverEntrypoint,
    homeDir: "/home/op",
  } as unknown as InstallerDeps;
  return { deps, logs, confirm };
}

describe("island-axi hooks step", () => {
  const saved: Record<string, string | undefined> = {};
  let tmp: string;

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "island-hooks-test-"));
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("writes real hook files for the Claude Code settings in a temp home", () => {
    const home = path.join(tmp, "home");
    fs.mkdirSync(home, { recursive: true });
    process.env["HOME"] = home;
    process.env["CODEX_HOME"] = path.join(tmp, "codex");
    process.env["XDG_CONFIG_HOME"] = path.join(tmp, "xdg");

    const execPath = path.join(tmp, "pkg", "build", "cli", "island-axi.js");
    fs.mkdirSync(path.dirname(execPath), { recursive: true });
    fs.writeFileSync(execPath, "#!/usr/bin/env node\n");

    const res = createDefaultAxiHooksAdapter().installHooks({ execPath, homeDir: home });
    expect(res.claude).toBe(true);
    const settings = fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8");
    expect(settings).toContain("island-axi");
  });

  it("does not prompt or install when running from a transient npx folder", async () => {
    const installHooks = vi.fn();
    const { deps, logs, confirm } = makeDeps(
      "/home/op/.npm/_npx/abc/node_modules/island-router-mcp/build/server.js",
      installHooks,
      true,
    );
    const res = await runAxiHooksStep(deps);
    expect(installHooks).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(res.configured).toBe(false);
    expect(res.detail).toContain("npm install -g island-router-mcp");
    expect(logs.join("\n")).toContain("island-axi setup hooks");
  });

  it("passes the real island-axi path and home dir, and reports failure when nothing was written", async () => {
    const installHooks = vi.fn(() => ({
      claude: false,
      codex: false,
      opencode: false,
      errors: ["settings.json is read-only"],
    }));
    const { deps, logs } = makeDeps("/opt/island-router-mcp/build/server.js", installHooks, true);
    const res = await runAxiHooksStep(deps);
    expect(installHooks).toHaveBeenCalledWith({
      execPath: path.join("/opt/island-router-mcp/build", "cli", "island-axi.js"),
      homeDir: "/home/op",
    });
    expect(res.configured).toBe(false);
    expect(res.detail).toContain("settings.json is read-only");
    const out = logs.join("\n");
    expect(out).toContain("stop:warn:No SessionStart hooks were written: settings.json is read-only");
  });

  it("reports the agents that were installed and warns about errors", async () => {
    const installHooks = vi.fn(() => ({
      claude: true,
      codex: false,
      opencode: true,
      errors: ["codex config skipped"],
    }));
    const { deps, logs } = makeDeps("/opt/island-router-mcp/build/server.js", installHooks, true);
    const res = await runAxiHooksStep(deps);
    expect(res).toEqual({ configured: true, detail: "Installed for Claude Code, OpenCode" });
    expect(logs).toContain("codex config skipped");
  });
});

describe("axiCommand helpers", () => {
  it("detects transient npx paths and picks the right command form", () => {
    expect(isTransientNpxPath("/x/_npx/y/build/server.js")).toBe(true);
    expect(isTransientNpxPath("/opt/island-router-mcp/build/server.js")).toBe(false);
    expect(axiCommand("/x/_npx/y/build/server.js", "status")).toBe(
      "npx -y -p island-router-mcp island-axi status",
    );
    expect(axiCommand("/opt/island-router-mcp/build/server.js", "status")).toBe("island-axi status");
  });
});
