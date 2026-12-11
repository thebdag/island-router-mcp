import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecAdapter, InstallerDeps, PromptAdapter } from "../src/installer/prompts.js";
import {
  buildClaudeCodeAddArgs,
  buildMcpServerEntry,
  detectAiHosts,
  formatClaudeCodeCommand,
  patchAiHostConfig,
  registerClaudeCode,
  runAiClientsStep,
  type DetectedAiHost,
} from "../src/installer/steps/aiClients.js";
import { renderSummaryCard } from "../src/installer/ui.js";

const entry = buildMcpServerEntry(
  "/home/op/.npm/_npx/abc/node_modules/island-router-mcp/build/server.js",
  "/home/op/.island-router/devices.json",
);

const host: DetectedAiHost = {
  id: "claude-code",
  name: "Claude Code",
  configPath: "/home/op/.claude.json",
  schema: "claudeCli",
  detected: true,
};

function execMock(results: Array<{ exitCode: number; stdout?: string; stderr?: string }>) {
  const calls: Array<{ command: string; args: string[] }> = [];
  let i = 0;
  const adapter: ExecAdapter = {
    exec: vi.fn(async (command: string, args: string[]) => {
      calls.push({ command, args });
      const r = results[i++] ?? { exitCode: 0 };
      return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", exitCode: r.exitCode };
    }),
  };
  return { adapter, calls };
}

describe("Claude Code registration", () => {
  let tempHome: string;

  beforeEach(() => {
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "island-claude-code-test-"));
  });
  afterEach(() => {
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("detects Claude Code from ~/.claude.json or ~/.claude, not from the home dir alone", () => {
    const find = () => detectAiHosts(tempHome, "linux", {}).find((h) => h.id === "claude-code")!;
    expect(find().configPath).toBe(path.join(tempHome, ".claude.json"));
    expect(find().schema).toBe("claudeCli");
    expect(find().detected).toBe(false);

    fs.mkdirSync(path.join(tempHome, ".claude"));
    expect(find().detected).toBe(true);

    const customDir = path.join(tempHome, "cc-config");
    const custom = () =>
      detectAiHosts(tempHome, "linux", { CLAUDE_CONFIG_DIR: customDir }).find(
        (h) => h.id === "claude-code",
      )!;
    expect(custom().configPath).toBe(path.join(customDir, ".claude.json"));
    expect(custom().detected).toBe(false);
    fs.mkdirSync(customDir);
    expect(custom().detected).toBe(true);
  });

  it("builds a user-scope add-json call with a stdio server definition", () => {
    const args = buildClaudeCodeAddArgs(entry);
    expect(args.slice(0, 5)).toEqual(["mcp", "add-json", "--scope", "user", "island-router-mcp"]);
    expect(JSON.parse(args[5]!)).toEqual({
      type: "stdio",
      command: "npx",
      args: ["-y", "-p", "island-router-mcp", "island-mcp-server"],
      env: { ISLAND_DEVICE_INVENTORY: "/home/op/.island-router/devices.json" },
    });
  });

  it("formats a copy-ready shell command and escapes single quotes", () => {
    expect(formatClaudeCodeCommand(entry)).toMatch(
      /^claude mcp add-json --scope user island-router-mcp '\{"type":"stdio".*\}'$/,
    );
    const quoted = buildMcpServerEntry("/opt/it's/server.js", "/home/op/devices.json");
    expect(formatClaudeCodeCommand(quoted)).toContain(`/opt/it'\\''s/server.js`);
  });

  it("removes any old registration, then adds the server", async () => {
    const { adapter, calls } = execMock([
      { exitCode: 1, stderr: "No MCP server found with name: island-router-mcp" },
      { exitCode: 0, stdout: "Added stdio MCP server island-router-mcp to user config" },
    ]);

    const res = await registerClaudeCode(host, entry, adapter);

    expect(res).toMatchObject({ id: "claude-code", status: "configured" });
    expect(calls.map((c) => c.command)).toEqual(["claude", "claude"]);
    expect(calls[0]!.args).toEqual(["mcp", "remove", "--scope", "user", "island-router-mcp"]);
    expect(calls[1]!.args).toEqual(buildClaudeCodeAddArgs(entry));
  });

  it("falls back to a manual command when the claude CLI is missing", async () => {
    const { adapter, calls } = execMock([{ exitCode: 1, stderr: "spawn claude ENOENT" }]);

    const res = await registerClaudeCode(host, entry, adapter);

    expect(res.status).toBe("manual");
    expect(res.error).toContain("not on PATH");
    expect(res.manualSnippet).toBe(formatClaudeCodeCommand(entry));
    expect(calls).toHaveLength(1);
  });

  it("falls back to a manual command when add-json fails", async () => {
    const { adapter } = execMock([
      { exitCode: 0 },
      { exitCode: 1, stderr: "Invalid configuration\nmore detail" },
    ]);
    const res = await registerClaudeCode(host, entry, adapter);
    expect(res.status).toBe("manual");
    expect(res.error).toMatch(/^Invalid configuration; /);

    const silent = execMock([{ exitCode: 0 }, { exitCode: 2 }]);
    expect((await registerClaudeCode(host, entry, silent.adapter)).error).toMatch(
      /^claude exited with code 2; /,
    );
  });

  it("says when a failed re-add left the user without the earlier registration", async () => {
    const removedThenFailed = execMock([{ exitCode: 0 }, { exitCode: 1, stderr: "boom" }]);
    const res = await registerClaudeCode(host, entry, removedThenFailed.adapter);
    expect(res.error).toContain("boom");
    expect(res.error).toContain("earlier island-router-mcp registration was removed");

    const nothingRemoved = execMock([{ exitCode: 1 }, { exitCode: 1, stderr: "boom" }]);
    const res2 = await registerClaudeCode(host, entry, nothingRemoved.adapter);
    expect(res2.error).toBe("boom");
    expect(res2.error).not.toContain("earlier island-router-mcp registration was removed");
  });

  it("refuses to file-edit a CLI-registered host", () => {
    expect(() =>
      patchAiHostConfig(host, entry, { now: new Date(), platform: "linux" }),
    ).toThrow(/registerClaudeCode/);
  });

  it("runs from the AI hosts step and shows the manual command when needed", async () => {
    fs.mkdirSync(path.join(tempHome, ".claude"));
    const notes: Array<{ msg: string; title?: string }> = [];
    const warnings: string[] = [];
    const prompts = {
      spinner: () => ({ start: () => {}, message: () => {}, stop: () => {} }),
      multiselect: async () => ["claude-code"],
      isCancel: (v: unknown): v is symbol => typeof v === "symbol",
      success: () => {},
      warn: (m: string) => warnings.push(m),
      note: (msg: string, title?: string) => notes.push({ msg, title }),
    } as unknown as PromptAdapter;
    const { adapter } = execMock([{ exitCode: 1, stderr: "spawn claude ENOENT" }]);

    const results = await runAiClientsStep(
      {
        prompts,
        exec: adapter,
        homeDir: tempHome,
        platform: "linux",
        env: {},
        now: () => new Date("2026-12-10T00:00:00Z"),
        serverEntrypoint: "/opt/island-router-mcp/build/server.js",
      } as unknown as InstallerDeps,
      path.join(tempHome, ".island-router", "devices.json"),
    );

    expect(results.find((r) => r.id === "claude-code")?.status).toBe("manual");
    expect(results.filter((r) => r.id !== "claude-code").every((r) => r.status === "skipped")).toBe(
      true,
    );
    expect(warnings.join("\n")).toContain("Could not register Claude Code automatically");
    expect(notes[0]?.msg).toMatch(/^claude mcp add-json --scope user island-router-mcp /);

    const card = renderSummaryCard(
      {
        configRoot: tempHome,
        aiClients: results.map((r) => ({ name: r.name, configPath: r.configPath, status: r.status })),
        nextCommands: [],
      },
      { isColor: false, isUnicode: true, columns: 100 },
    );
    expect(card).toContain("Claude Code: finish the manual step shown above");
  });
});
