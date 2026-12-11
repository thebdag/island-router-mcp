/**
 * installer/index.ts — Main guided installer orchestrator for `npx island-router-mcp`.
 * Handles --help/--version, non-TTY fast-fail (exit 2), idempotent re-run modes,
 * SIGINT/Esc cancellation (exit 130), and completion summary card.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOsSecretStore } from "../credentialStore.js";
import type { DeviceConfig } from "../islandSsh.js";
import { PathAccessError, resolveLocalPath } from "../safePath.js";
import {
  createClackPromptAdapter,
  createDefaultAxiHooksAdapter,
  createDefaultExecAdapter,
  createDefaultFetchAdapter,
  createDefaultRouterAdapter,
  defaultRandomHex,
  defaultSleep,
  detectPrimaryLanIpv4,
  InstallerCancelledError,
  unwrapPrompt,
  type InstallerDeps,
} from "./prompts.js";
import { runAiClientsStep, type AiClientPatchResult } from "./steps/aiClients.js";
import { runAxiHooksStep, type AxiHooksStepResult } from "./steps/axiHooks.js";
import {
  forgetRouterPasswords,
  migrateEnvPassword,
  readEnvFile,
  storeRouterPassword,
} from "./steps/credentials.js";
import { runGrafanaStep, type GrafanaStepResult } from "./steps/grafana.js";
import { redactSecrets, runRouterStep } from "./steps/router.js";
import {
  detectExistingConfig,
  ensureConfigRoot,
  resetConfigRoot,
  upsertDeviceInventory,
  upsertEnvFile,
} from "./steps/storage.js";
import {
  detectTerminalCapabilities,
  renderBanner,
  renderStatusLine,
  renderStepHeader,
  renderSummaryCard,
  type InstallSummary,
} from "./ui.js";

export type ReRunMode =
  | "update_router"
  | "configure_grafana"
  | "rewire_clients"
  | "fresh_reset";

export interface InstallerRunOptions {
  argv?: string[];
  isTty?: boolean;
  configRoot?: string;
  deps?: Partial<InstallerDeps>;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  healthTimeoutMs?: number;
  healthPollIntervalMs?: number;
}

export interface InstallerRunResult {
  exitCode: number;
  summary?: InstallSummary;
  cancelled?: boolean;
}

export function readPackageVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(path.join(here, "../../package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "0.7.0";
  } catch {
    return "0.7.0";
  }
}

export function resolveDefaultServerEntrypoint(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../server.js");
}

export function formatHelpText(version: string): string {
  return [
    `island-router-mcp v${version} — One-Step Guided Installer`,
    "",
    "Usage:",
    "  npx island-router-mcp [options]",
    "",
    "Options:",
    "  -h, --help       Show this help text and exit",
    "  -v, --version    Print package version and exit",
    "",
    "Named operational binaries (strictly non-interactive):",
    "  island-axi           Token-efficient agent CLI (TOON output)",
    "  island-mcp-server    MCP stdio server for Cursor, Claude Desktop & Antigravity",
    "",
    "Default configuration root:",
    "  ~/.island-router/    (devices.json, 0600 .env, optional observability/)",
    "",
  ].join("\n");
}

export function formatNonTtyError(): string {
  return [
    "[island-router-mcp] Interactive TTY required for the guided installer.",
    "",
    "Headless / CI environments can configure Island Router manually with environment variables:",
    "  export ISLAND_DEVICE_INVENTORY=~/.island-router/devices.json",
    "  export ROUTER_IP='192.168.2.1'",
    "  export ROUTER_PASS='your-router-password'   # single-quote if containing ! @ ^ &",
    "",
    "Then invoke non-interactive operational binaries directly:",
    "  island-axi status",
    "  island-mcp-server",
    "",
  ].join("\n");
}

export function buildDefaultDeps(overrides?: Partial<InstallerDeps>): InstallerDeps {
  const env = overrides?.env ?? process.env;
  const platform = overrides?.platform ?? process.platform;
  const caps = overrides?.caps ?? detectTerminalCapabilities(env, process.stdout, platform);

  return {
    prompts: overrides?.prompts ?? createClackPromptAdapter(caps),
    exec: overrides?.exec ?? createDefaultExecAdapter(),
    fetch: overrides?.fetch ?? createDefaultFetchAdapter(),
    router: overrides?.router ?? createDefaultRouterAdapter(),
    axiHooks: overrides?.axiHooks ?? createDefaultAxiHooksAdapter(),
    caps,
    homeDir: overrides?.homeDir ?? (env["HOME"] || os.homedir()),
    cwd: overrides?.cwd ?? process.cwd(),
    platform,
    env,
    now: overrides?.now ?? (() => new Date()),
    version: overrides?.version ?? readPackageVersion(),
    serverEntrypoint: overrides?.serverEntrypoint ?? resolveDefaultServerEntrypoint(),
    randomHex: overrides?.randomHex ?? defaultRandomHex,
    detectLanIpv4: overrides?.detectLanIpv4 ?? detectPrimaryLanIpv4,
    sleep: overrides?.sleep ?? defaultSleep,
    secrets:
      overrides && "secrets" in overrides
        ? overrides.secrets
        : createOsSecretStore(platform, env),
  };
}

/** Run the guided installer workflow and return a POSIX exit code. */
export async function runInstaller(
  options: InstallerRunOptions = {},
): Promise<InstallerRunResult> {
  const argv = options.argv ?? process.argv.slice(2);
  const writeOut = options.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const writeErr = options.stderr ?? ((chunk: string) => process.stderr.write(chunk));
  const version = options.deps?.version ?? readPackageVersion();

  // REQ-NFR-004: Non-interactive --help and --version exit 0 immediately
  if (argv.includes("--help") || argv.includes("-h")) {
    writeOut(formatHelpText(version));
    return { exitCode: 0 };
  }
  if (argv.includes("--version") || argv.includes("-v")) {
    writeOut(`${version}\n`);
    return { exitCode: 0 };
  }

  // REQ-ERR-001: Fast-fail with exit code 2 when no interactive TTY is attached
  const isTty =
    options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!isTty) {
    writeErr(formatNonTtyError());
    return { exitCode: 2 };
  }

  const deps = buildDefaultDeps(options.deps);
  const { prompts, caps, homeDir, platform } = deps;

  let externalSideEffectStarted = false;
  const knownSecrets: Array<string | undefined> = [];

  try {
    // REQ-004: Branded banner
    prompts.print(renderBanner(caps, deps.version));

    // REQ-002 & REQ-NFR-003: Configuration root selection confined to home/cwd
    const defaultRoot = options.configRoot ?? path.join(homeDir, ".island-router");
    let configRoot: string;

    if (options.configRoot) {
      configRoot = ensureConfigRoot(options.configRoot, platform);
    } else {
      const enteredRoot = unwrapPrompt(
        prompts,
        await prompts.text({
          message: "Configuration directory",
          placeholder: defaultRoot,
          defaultValue: defaultRoot,
          initialValue: defaultRoot,
          validate: (val) => {
            try {
              resolveLocalPath(val.trim(), "config directory");
              return undefined;
            } catch (err) {
              return err instanceof Error ? err.message : String(err);
            }
          },
        }),
      ).trim();
      configRoot = ensureConfigRoot(enteredRoot, platform);
    }

    // REQ-NFR-002: Detect existing configuration and offer idempotent re-run modes
    const existing = detectExistingConfig(configRoot);
    let mode: ReRunMode | "first_run" = "first_run";

    if (existing.exists) {
      mode = unwrapPrompt(
        prompts,
        await prompts.select<ReRunMode>({
          message: `Existing configuration detected in ${configRoot}. What would you like to do?`,
          options: [
            {
              value: "update_router",
              label: "Update router credentials",
              hint: "Re-verify SSH and update devices.json & .env",
            },
            {
              value: "configure_grafana",
              label: "Add or reconfigure Grafana",
              hint: "Local Docker stack or existing receiver + dashboards",
            },
            {
              value: "rewire_clients",
              label: "Re-wire AI clients",
              hint: "Cursor, Claude Desktop, Antigravity & island-axi hooks",
            },
            {
              value: "fresh_reset",
              label: "Fresh reset",
              hint: "Clear saved config and run the full wizard",
            },
          ],
        }),
      );

      if (mode === "fresh_reset") {
        const previousDeviceId = readEnvFile(existing.envPath)["ISLAND_DEVICE_ID"];
        await forgetRouterPasswords(deps.secrets, [
          ...existing.existingDevices.map((d) => d.id),
          ...(previousDeviceId ? [previousDeviceId] : []),
        ]);
        resetConfigRoot(configRoot);
        ensureConfigRoot(configRoot, platform);
      }
    }

    const devicesPath = path.join(configRoot, "devices.json");
    const envPath = path.join(configRoot, ".env");

    // Move a plain-text ROUTER_PASS from an older install into the OS keychain.
    if (existing.exists && mode !== "fresh_reset") {
      const migration = await migrateEnvPassword(
        deps.secrets,
        envPath,
        existing.existingDevices,
        platform,
      );
      if (migration.status === "moved") {
        prompts.success(`Moved the saved router password from ${envPath} into the ${migration.label}`);
      } else if (migration.status === "kept") {
        prompts.warn(
          `Router password stays in the private 0600 ${envPath}: ${migration.reason}`,
        );
      }
    }

    const runRouter = mode === "first_run" || mode === "fresh_reset" || mode === "update_router";
    const runClients = mode === "first_run" || mode === "fresh_reset" || mode === "rewire_clients";
    const runHooks = mode === "first_run" || mode === "fresh_reset" || mode === "rewire_clients";
    const runGrafana =
      mode === "first_run" || mode === "fresh_reset" || mode === "configure_grafana";

    const totalSteps =
      (runRouter ? 1 : 0) +
      (runClients ? 1 : 0) +
      (runHooks ? 1 : 0) +
      (runGrafana ? 1 : 0);
    let currentStep = 0;

    let activeDevice: DeviceConfig | undefined = existing.existingDevices[0];
    let routerPassword: string | undefined;
    let routerVerified = false;
    let routerFirmware: string | undefined;
    let routerHostname: string | undefined;
    let passwordStore: string | undefined;

    if (runRouter) {
      currentStep += 1;
      prompts.print(
        renderStepHeader(currentStep, totalSteps, "Island Router Connection & Credentials", caps),
      );
      const routerResult = await runRouterStep(
        deps,
        mode === "fresh_reset" ? undefined : existing.existingDevices[0],
      );
      activeDevice = routerResult.device;
      routerPassword = routerResult.password;
      knownSecrets.push(routerPassword);
      routerVerified = routerResult.verified;
      routerFirmware = routerResult.versionInfo?.firmware || undefined;
      routerHostname = routerResult.versionInfo?.hostname || undefined;

      // REQ-011: Persist devices.json (zero password fields) and 0600 .env
      upsertDeviceInventory(devicesPath, routerResult.device, platform);
      const envUpdates: Record<string, string | null | undefined> = {
        ISLAND_DEVICE_INVENTORY: devicesPath,
        ISLAND_DEVICE_ID: routerResult.device.id,
        ROUTER_IP: routerResult.device.host,
        ROUTER_PORT: String(routerResult.device.port),
        ROUTER_USER: routerResult.device.username,
      };
      if (routerResult.device.authMethod === "password" && routerResult.password !== undefined) {
        const saved = await storeRouterPassword(
          deps.secrets,
          routerResult.device.id,
          routerResult.password,
        );
        envUpdates["ROUTER_PASS"] = saved.envValue;
        passwordStore =
          saved.result.location === "keychain" ? saved.result.label : "0600 .env file";
        if (saved.result.location === "keychain") {
          prompts.success(`Saved router password to the ${saved.result.label}`);
        } else {
          prompts.warn(
            `No OS keychain available (${saved.result.reason}). Saved the router password in the private 0600 ${envPath} instead.`,
          );
        }
      } else if (routerResult.device.authMethod === "key") {
        envUpdates["ROUTER_PASS"] = null;
        await forgetRouterPasswords(deps.secrets, [routerResult.device.id]);
      }
      upsertEnvFile(envPath, envUpdates, platform);
      prompts.success(`Saved router settings to ${devicesPath} and ${envPath}`);
    }

    let aiClients: AiClientPatchResult[] = [];
    if (runClients) {
      currentStep += 1;
      prompts.print(renderStepHeader(currentStep, totalSteps, "AI Host MCP Configuration", caps));
      aiClients = await runAiClientsStep(deps, devicesPath);
    }

    let axiHooks: AxiHooksStepResult | undefined;
    if (runHooks) {
      currentStep += 1;
      prompts.print(renderStepHeader(currentStep, totalSteps, "island-axi Agent Hooks", caps));
      axiHooks = await runAxiHooksStep(deps);
    }

    let grafana: GrafanaStepResult | undefined;
    if (runGrafana) {
      currentStep += 1;
      prompts.print(
        renderStepHeader(currentStep, totalSteps, "Optional Grafana Observability", caps),
      );
      grafana = await runGrafanaStep(deps, {
        configRoot,
        envPath,
        device: activeDevice,
        routerPassword,
        routerVerified,
        routerHostname,
        onExternalSideEffect: () => {
          externalSideEffectStarted = true;
        },
        healthTimeoutMs: options.healthTimeoutMs,
        healthPollIntervalMs: options.healthPollIntervalMs,
      });
      knownSecrets.push(grafana.grafanaPassword);
    }

    const nextCommands = [
      "island-axi status",
      "island-axi neighbors",
      "island-axi subscribers --category iot",
    ];
    if (grafana?.mode === "local-scaffolded" && grafana.dockerNote) {
      nextCommands.unshift(grafana.dockerNote);
    }

    const summary: InstallSummary = {
      configRoot,
      router: activeDevice
        ? {
            id: activeDevice.id,
            host: activeDevice.host,
            port: activeDevice.port,
            username: activeDevice.username,
            authMethod: activeDevice.authMethod,
            passwordStore,
            verified: routerVerified,
            firmware: routerFirmware,
            hostname: routerHostname,
          }
        : undefined,
      aiClients: aiClients.map((c) => ({
        name: c.name,
        configPath: c.configPath,
        status: c.status,
        backupPath: c.backupPath,
      })),
      axiHooks,
      grafana: grafana
        ? {
            mode: grafana.mode,
            url: grafana.url,
            username: grafana.username,
            observabilityDir: grafana.observabilityDir,
            syslogConfigured: grafana.syslogConfigured,
            syslogTarget: grafana.syslogTarget,
            includeTrafficEtl: grafana.includeTrafficEtl,
            customTopics: grafana.customTopics,
            dockerNote: grafana.dockerNote,
          }
        : undefined,
      nextCommands,
    };

    prompts.print("");
    prompts.print(renderSummaryCard(summary, caps));

    return { exitCode: 0, summary };
  } catch (err) {
    if (err instanceof InstallerCancelledError) {
      const note =
        externalSideEffectStarted || err.externalSideEffectStarted
          ? "Setup cancelled. Note: an external action (Docker Compose or router write memory) was already initiated."
          : "Setup cancelled. No partial configuration changes were left behind.";
      prompts.print(renderStatusLine("warn", note, caps));
      return { exitCode: 130, cancelled: true };
    }

    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = redactSecrets(rawMsg, knownSecrets);
    writeErr(`${renderStatusLine("fail", `Installer error: ${safeMsg}`, caps)}\n`);
    return { exitCode: 1 };
  }
}
