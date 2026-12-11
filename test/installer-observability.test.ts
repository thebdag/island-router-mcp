import { describe, expect, it } from "vitest";
import type { InstallerDeps, PromptAdapter, SelectPromptOptions } from "../src/installer/prompts.js";
import { validateSyslogLevelInput } from "../src/installer/steps/grafana.js";
import { runRouterStep } from "../src/installer/steps/router.js";
import {
  generateObservabilityFiles,
  parseCustomTopics,
  type ObservabilityTemplateOptions,
} from "../src/installer/templates/observability.js";

describe("observability templates (REQ-018, REQ-020, REQ-021, REQ-022)", () => {
  const baseOpts: ObservabilityTemplateOptions = {
    routerHostname: "Island-GW",
    syslogPort: 1514,
    syslogProtocol: "udp",
    retentionPeriod: "30d",
    includeTrafficEtl: false,
    customTopics: [],
  };

  it("generates pinned Loki/Promtail/Grafana manifests with zero hardcoded 'changeme' password", () => {
    const files = generateObservabilityFiles(baseOpts);

    expect(Object.keys(files)).toEqual([
      "docker-compose.yml",
      "loki-config.yaml",
      "promtail-config.yaml",
      "grafana/provisioning/datasources/loki.yaml",
      "grafana/provisioning/dashboards/dashboards.yaml",
      "grafana/provisioning/dashboards/island-router-overview.json",
    ]);

    expect(files["docker-compose.yml"]).toContain("grafana/loki:3.4.0");
    expect(files["docker-compose.yml"]).toContain("grafana/promtail:3.4.0");
    expect(files["docker-compose.yml"]).toContain("grafana/grafana:11.5.0");
    expect(files["docker-compose.yml"]).toContain('- "127.0.0.1:3100:3100"');
    expect(files["docker-compose.yml"]).not.toContain('- "3100:3100"');
    expect(files["docker-compose.yml"]).toContain('- "127.0.0.1:3000:3000"');
    expect(files["docker-compose.yml"]).not.toContain('- "3000:3000"');
    expect(files["docker-compose.yml"]).toContain('- "1514:1514/udp"');
    expect(files["docker-compose.yml"]).toContain("- ./.env");
    expect(files["docker-compose.yml"]).not.toContain("../.env");
    expect(files["docker-compose.yml"]).not.toContain("changeme");
    expect(files["loki-config.yaml"]).toContain("retention_period: 30d");
    // Loki 3.x exits at startup ("compactor.delete-request-store should be configured when
    // retention is enabled") unless retention has a delete-request store.
    expect(files["loki-config.yaml"]).toMatch(
      /compactor:\n(?: {2}.*\n)*? {2}retention_enabled: true\n(?: {2}.*\n)*? {2}delete_request_store: filesystem\n/,
    );
    expect(files["promtail-config.yaml"]).toContain("listen_address: 0.0.0.0:1514");
    expect(files["promtail-config.yaml"]).not.toContain("island-traffic");

    const dashboard = JSON.parse(
      files["grafana/provisioning/dashboards/island-router-overview.json"],
    ) as {
      panels: Array<{ title: string }>;
      annotations: { list: Array<{ name: string }> };
    };
    expect(dashboard.panels.some((p) => p.title.includes("Syslog"))).toBe(true);
    expect(dashboard.panels.some((p) => p.title.includes("Traffic ETL"))).toBe(false);
    expect(dashboard.panels.some((p) => p.title.includes("Custom"))).toBe(false);
    expect(dashboard.annotations.list).toHaveLength(1);
  });

  it("keeps custom port, protocol, and retention mutually consistent (REQ-020)", () => {
    const files = generateObservabilityFiles({
      ...baseOpts,
      syslogPort: 5514,
      syslogProtocol: "tcp",
      retentionPeriod: "14d",
    });

    expect(files["docker-compose.yml"]).toContain("5514:5514/tcp");
    expect(files["promtail-config.yaml"]).toContain("listen_address: 0.0.0.0:5514");
    expect(files["promtail-config.yaml"]).toContain("listen_protocol: tcp");
    expect(files["loki-config.yaml"]).toContain("retention_period: 14d");
  });

  it("adds show history traffic ETL scrape job and panels when opted in (REQ-021)", () => {
    const files = generateObservabilityFiles({
      ...baseOpts,
      includeTrafficEtl: true,
    });

    expect(files["docker-compose.yml"]).toContain("./traffic-data:/data/traffic:ro");
    expect(files["promtail-config.yaml"]).toContain("job_name: island-traffic");

    const dashboard = JSON.parse(
      files["grafana/provisioning/dashboards/island-router-overview.json"],
    ) as {
      tags: string[];
      panels: Array<{ title: string }>;
    };
    expect(dashboard.tags).toContain("traffic-etl");
    expect(dashboard.panels.some((p) => p.title.includes("Network Traffic ETL"))).toBe(true);
    expect(dashboard.panels.some((p) => p.title.includes("Bytes by Device"))).toBe(true);
    expect(dashboard.panels.some((p) => p.title.includes("Top Destinations"))).toBe(true);
  });

  it("sanitizes custom monitoring priorities and generates matching panels and annotations (REQ-022)", () => {
    const topics = parseCustomTopics("wireguard drops, guest vlan; wireguard drops, !!! , ");
    expect(topics).toEqual(["wireguard drops", "guest vlan"]);

    const files = generateObservabilityFiles({
      ...baseOpts,
      customTopics: topics,
    });

    const dashboard = JSON.parse(
      files["grafana/provisioning/dashboards/island-router-overview.json"],
    ) as {
      panels: Array<{ title: string; targets?: Array<{ expr: string }> }>;
      annotations: { list: Array<{ name: string; expr?: string }> };
    };

    const wgPanel = dashboard.panels.find((p) => p.title === "Custom Priority: wireguard drops");
    const vlanPanel = dashboard.panels.find((p) => p.title === "Custom Priority: guest vlan");
    expect(wgPanel?.targets?.[0]?.expr).toContain("wireguard.*drops");
    expect(vlanPanel?.targets?.[0]?.expr).toContain("guest.*vlan");
    expect(dashboard.annotations.list.some((a) => a.name === "Priority: wireguard drops")).toBe(
      true,
    );
    expect(dashboard.annotations.list.some((a) => a.name === "Priority: guest vlan")).toBe(true);
  });
});

describe("installer prompt wording (F15)", () => {
  it("describes the syslog level range in the router's own terms", () => {
    expect(validateSyslogLevelInput("9")).toContain("verbose debug");
    expect(validateSyslogLevelInput("6")).toBeUndefined();
  });

  it("tells the operator the password goes to the OS keychain, not just .env", async () => {
    const CANCEL = Symbol("cancel");
    const answers: unknown[] = ["island-edge-1", "192.168.2.1", "22", "admin"];
    let idx = 0;
    let authSelect: SelectPromptOptions<string> | undefined;
    const prompts = {
      text: async () => answers[idx++],
      select: async (o: SelectPromptOptions<string>) => {
        authSelect = o;
        return CANCEL;
      },
      isCancel: (v: unknown): v is symbol => v === CANCEL,
    } as unknown as PromptAdapter;

    await expect(
      runRouterStep({ prompts, secrets: undefined } as unknown as InstallerDeps),
    ).rejects.toThrow(/cancelled/);
    const passwordOption = authSelect?.options.find((o) => o.value === "password");
    expect(passwordOption?.hint).toContain("keychain");
  });
});
