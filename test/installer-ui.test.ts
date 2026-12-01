import { describe, expect, it } from "vitest";
import {
  detectTerminalCapabilities,
  renderBanner,
  renderStatusLine,
  renderStepHeader,
  renderSummaryCard,
  stripAnsi,
  type InstallSummary,
  type TerminalCapabilities,
} from "../src/installer/ui.js";

const SAMPLE_SUMMARY: InstallSummary = {
  configRoot: "/home/operator/.island-router",
  router: {
    id: "island-edge-1",
    host: "192.168.2.1",
    port: 22,
    username: "admin",
    authMethod: "password",
    verified: true,
    firmware: "4.1",
    hostname: "Island-GW",
  },
  aiClients: [
    {
      name: "Cursor",
      configPath: "/home/operator/.cursor/mcp.json",
      status: "configured",
      backupPath: "/home/operator/.cursor/mcp.json.bak.20261201T140000Z",
    },
    {
      name: "Antigravity",
      configPath: "/home/operator/.gemini/antigravity/mcp_config.json",
      status: "configured",
    },
  ],
  axiHooks: {
    configured: true,
    detail: "Installed or up to date",
  },
  grafana: {
    mode: "local-running",
    url: "http://localhost:3000",
    username: "admin",
    observabilityDir: "/home/operator/.island-router/observability",
    syslogConfigured: true,
    syslogTarget: "192.168.2.50:1514 (udp, level 6 - info)",
    includeTrafficEtl: true,
    customTopics: ["wireguard drops", "guest vlan"],
  },
  nextCommands: ["island-axi status", "island-axi neighbors"],
};

describe("installer UI (REQ-004, REQ-005, REQ-006, REQ-007)", () => {
  it("renders vibrant ANSI banner, step headers, status badges, and summary card on color UTF-8 TTY", () => {
    const caps: TerminalCapabilities = { isColor: true, isUnicode: true, columns: 100 };

    const banner = renderBanner(caps, "0.6.0");
    expect(banner).toContain("island-router-mcp");
    expect(banner).toContain("\x1b[");
    expect(banner).toContain("╭");

    const step = renderStepHeader(1, 4, "Island Router Connection", caps);
    expect(stripAnsi(step)).toContain("Step 1 of 4");
    expect(step).toContain("\x1b[");

    const pass = renderStatusLine("pass", "Connected to Island-GW", caps, 245);
    const warn = renderStatusLine("warn", "Docker not running", caps, 1200);
    const fail = renderStatusLine("fail", "SSH auth failed", caps, 80);
    expect(stripAnsi(pass)).toContain("✔");
    expect(stripAnsi(pass)).toContain("245ms");
    expect(stripAnsi(warn)).toContain("▲");
    expect(stripAnsi(warn)).toContain("1.2s");
    expect(stripAnsi(fail)).toContain("✖");

    const card = renderSummaryCard(SAMPLE_SUMMARY, caps);
    const plain = stripAnsi(card);
    expect(plain).toContain("/home/operator/.island-router");
    expect(plain).toContain("island-edge-1");
    expect(plain).toContain("http://localhost:3000");
    expect(plain).toContain("island-axi status");
    expect(plain).toContain("wireguard drops");
  });

  it("emits 0 ANSI escape sequences under NO_COLOR=1 and respects FORCE_COLOR", () => {
    const noColorCaps = detectTerminalCapabilities(
      { NO_COLOR: "1", LANG: "en_US.UTF-8" },
      { isTTY: true, columns: 100 },
    );
    expect(noColorCaps.isColor).toBe(false);

    const outputs = [
      renderBanner(noColorCaps, "0.6.0"),
      renderStepHeader(2, 4, "AI Host MCP Configuration", noColorCaps),
      renderStatusLine("pass", "All good", noColorCaps, 50),
      renderSummaryCard(SAMPLE_SUMMARY, noColorCaps),
    ];
    for (const out of outputs) {
      expect(out).not.toMatch(/\x1b\[/);
    }

    const forceCaps = detectTerminalCapabilities(
      { FORCE_COLOR: "1", LANG: "en_US.UTF-8" },
      { isTTY: false, columns: 100 },
    );
    expect(forceCaps.isColor).toBe(true);
  });

  it("degrades to plain ASCII and zero horizontal overflow on 60-col non-UTF-8 terminals", () => {
    const narrowCaps = detectTerminalCapabilities(
      { NO_COLOR: "1", LANG: "C" },
      { isTTY: true, columns: 60 },
    );
    expect(narrowCaps.isColor).toBe(false);
    expect(narrowCaps.isUnicode).toBe(false);
    expect(narrowCaps.columns).toBe(60);

    const chunks = [
      renderBanner(narrowCaps, "0.6.0"),
      renderStepHeader(
        1,
        4,
        "Island Router Connection & Very Long Stage Heading That Wraps Cleanly",
        narrowCaps,
      ),
      renderStatusLine(
        "warn",
        "All observability manifests were generated successfully under /home/operator/.island-router/observability",
        narrowCaps,
        420,
      ),
      renderSummaryCard(SAMPLE_SUMMARY, narrowCaps),
    ];

    for (const chunk of chunks) {
      expect(chunk).not.toMatch(/\x1b\[/);
      expect(chunk).not.toMatch(/[╭╮╰╯─│✔▲✖]/);
      for (const line of chunk.split("\n")) {
        expect(stripAnsi(line).length).toBeLessThanOrEqual(60);
      }
    }
  });
});
