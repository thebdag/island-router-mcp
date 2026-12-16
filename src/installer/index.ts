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
import { axiCommand } from "./axiCommand.js";
import { runAiClientsStep, type AiClientPatchResult } from "./steps/aiClients.js";
import { runAxiHooksStep, type AxiHooksStepResult } from "./steps/axiHooks.js";
import {
  forgetRouterPasswords,
  migrateEnvPassword,
  readEnvFile,
  storeRouterPassword,
} from "./steps/credentials.js";
import {
  GRAFANA_PASSWORD_PENDING_KEY,
  runGrafanaStep,
  type GrafanaStepResult,
} from "./steps/grafana.js";
import { redactSecrets, runReadLoginStep, runRouterStep } from "./steps/router.js";
import {
  backupCorruptInventory,
  detectExistingConfig,
  ensureConfigRoot,
  readComposeEnvValue,
  resetConfigRoot,
  upsertDeviceInventory,
  upsertEnvFile,
  validateConfigRootInput,
  type ExistingConfigState,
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

/** Changes the interactive installer has already made in this process, for the cancel note. */
let changesThisRun: string[] = [];
/** True once Docker Compose or a router write was started (they outlive the installer). */
let externalActionStarted = false;

function recordChange(what: string, external = false): void {
  changesThisRun.push(what);
  if (external) externalActionStarted = true;
}

/**
 * Clear the previous install for a Fresh reset. Runs only once the new router settings are
 * ready to save, so cancelling earlier in the wizard leaves everything as it was.
 * The Grafana admin password is written back right away: the kept Grafana data volume still
 * expects it, whatever happens in the rest of this run.
 */
async function runFreshReset(
  deps: InstallerDeps,
  existing: ExistingConfigState,
  configRoot: string,
): Promise<void> {
  const { prompts, platform } = deps;
  const obsEnvPath = path.join(existing.observabilityDir, ".env");
  const previousGrafanaPassword = readComposeEnvValue(obsEnvPath, "GRAFANA_ADMIN_PASSWORD");
  const previousGrafanaPending = readComposeEnvValue(obsEnvPath, GRAFANA_PASSWORD_PENDING_KEY);

  if (fs.existsSync(path.join(existing.observabilityDir, "docker-compose.yml"))) {
    const spin = prompts.spinner();
    spin.start("Stopping the Grafana containers (docker compose down; stored data is kept)...");
    const res = await deps.exec.exec("docker", ["compose", "down"], {
      cwd: existing.observabilityDir,
      timeoutMs: 120_000,
    });
    if (res.exitCode === 0) {
      spin.stop("Grafana containers stopped", "pass");
      recordChange("Stopped the Grafana containers", true);
    } else {
      const detail = (res.stderr.trim() || res.stdout.trim()).split(/\r?\n/)[0] || `exit code ${res.exitCode}`;
      spin.stop(`Could not stop the Grafana containers: ${detail}`, "warn");
      prompts.warn("If they are still running, stop them with: docker compose -p observability down");
    }
  }

  const previousDeviceId = readEnvFile(existing.envPath)["ISLAND_DEVICE_ID"];
  await forgetRouterPasswords(deps.secrets, [
    ...existing.existingDevices.map((d) => d.id),
    ...(previousDeviceId ? [previousDeviceId] : []),
  ]);
  resetConfigRoot(configRoot);
  ensureConfigRoot(configRoot, platform);
  recordChange(
    `Cleared devices.json, .env and observability/ in ${configRoot} and removed any saved router passwords`,
  );
  if (previousGrafanaPassword !== undefined) {
    fs.mkdirSync(existing.observabilityDir, { recursive: true });
    upsertEnvFile(
      obsEnvPath,
      {
        GRAFANA_ADMIN_PASSWORD: previousGrafanaPassword,
        GF_SECURITY_ADMIN_PASSWORD: previousGrafanaPassword,
        [GRAFANA_PASSWORD_PENDING_KEY]: previousGrafanaPending,
      },
      platform,
      "compose",
    );
    recordChange(`Kept the Grafana admin password in ${obsEnvPath} (the kept Grafana data still uses it)`);
  }
}

/** Plain-language note about what a cancelled run did and did not change. */
export function formatCancelNote(): string {
  if (changesThisRun.length === 0) {
    return "Setup cancelled. Nothing was changed.";
  }
  const external = externalActionStarted
    ? " An external action (Docker Compose or a router write) was already initiated."
    : "";
  return `Setup cancelled. These changes were already made: ${changesThisRun.join("; ")}.${external} Run npx island-router-mcp again to finish.`;
}

export function readPackageVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(path.join(here, "../../package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "0.9.0";
  } catch {
    return "0.9.0";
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
    "  island-mcp-server    MCP stdio server for Cursor, Claude Desktop, Claude Code & Antigravity",
    "",
    "Default configuration root:",
    "  ~/.island-router/    (devices.json, 0600 .env, optional observability/)",
    "",
  ].join("\n");
}

export function formatNonTtyError(
  serverEntrypoint: string = resolveDefaultServerEntrypoint(),
): string {
  return [
    "[island-router-mcp] Interactive TTY required for the guided installer.",
    "",
    "Headless / CI environments can configure Island Router manually with environment variables:",
    "  export ISLAND_DEVICE_INVENTORY=~/.island-router/devices.json",
    "  export ROUTER_IP='192.168.2.1'",
    "  export ROUTER_PASS='your-router-password'   # single-quote if containing ! @ ^ &",
    "",
    "Then invoke non-interactive operational binaries directly:",
    `  ${axiCommand(serverEntrypoint, "status")}`,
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

  // Fail loudly on anything we do not understand, rather than silently running the wizard.
  const knownFlags = new Set(["--help", "-h", "--version", "-v"]);
  const unknownFlag = argv.find((arg) => !knownFlags.has(arg));
  if (unknownFlag !== undefined) {
    writeErr(
      `[island-router-mcp] Unknown option: ${unknownFlag}\nRun \`npx island-router-mcp --help\` for usage.\n`,
    );
    return { exitCode: 2 };
  }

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

  changesThisRun = [];
  externalActionStarted = false;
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
          validate: (val) => validateConfigRootInput(val, homeDir),
        }),
      ).trim();
      configRoot = ensureConfigRoot(enteredRoot, platform);
    }

    // REQ-NFR-002: Detect existing configuration and offer idempotent re-run modes
    let existing = detectExistingConfig(configRoot);

    // An unusable devices.json must never be read as "no routers" and overwritten.
    if (existing.inventoryProblem) {
      const brokenPath = existing.devicesPath;
      prompts.warn(existing.inventoryProblem.message);
      const choice = unwrapPrompt(
        prompts,
        await prompts.select<"backup" | "stop">({
          message: `${brokenPath} can't be used as it is. What should setup do?`,
          options: [
            {
              value: "backup",
              label: "Move it aside and continue",
              hint: "Renamed to devices.json.corrupt-<time>; nothing is deleted",
            },
            {
              value: "stop",
              label: "Stop so I can fix it",
              hint: "Nothing is changed",
            },
          ],
          initialValue: "backup",
        }),
      );
      if (choice === "stop") {
        prompts.print(
          renderStatusLine(
            "warn",
            `Setup stopped. Nothing was changed. Fix ${brokenPath} (see devices.example.json) and run setup again.`,
            caps,
          ),
        );
        return { exitCode: 1 };
      }
      const backupPath = backupCorruptInventory(brokenPath);
      recordChange(`Moved the unusable devices.json to ${backupPath}`);
      prompts.success(`Moved ${brokenPath} to ${backupPath}`);
      prompts.info(
        "Routers listed in the old file are not carried over. Copy them back from the backup once it is fixed.",
      );
      existing = detectExistingConfig(configRoot);
    }
    let mode: ReRunMode | "first_run" = "first_run";

    while (existing.exists) {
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
              hint: "Cursor, Claude Desktop, Claude Code, Antigravity & island-axi hooks",
            },
            {
              value: "fresh_reset",
              label: "Fresh reset",
              hint: "Clear saved config and run the full wizard",
            },
          ],
        }),
      );

      if (mode !== "fresh_reset") {
        break;
      }
      const confirmed = unwrapPrompt(
        prompts,
        await prompts.confirm({
          message: `Fresh reset deletes devices.json, .env and observability/ in ${configRoot}, stops the Grafana containers (their stored logs, dashboards and admin password are kept), and removes saved router passwords from the keychain. Nothing is deleted until the new router settings are saved. Continue?`,
          initialValue: false,
        }),
      );
      if (confirmed) {
        break;
      }
    }

    const devicesPath = path.join(configRoot, "devices.json");
    const envPath = path.join(configRoot, ".env");

    // island-axi reads ~/.island-router unless ISLAND_DEVICE_INVENTORY points elsewhere.
    let isDefaultRoot = false;
    try {
      isDefaultRoot =
        configRoot === resolveLocalPath(path.join(homeDir, ".island-router"), "config directory");
    } catch (err) {
      if (!(err instanceof PathAccessError)) throw err;
    }
    const inventoryExport =
      platform === "win32"
        ? `$env:ISLAND_DEVICE_INVENTORY='${devicesPath.replace(/'/g, "''")}'`
        : `export ISLAND_DEVICE_INVENTORY='${devicesPath.replace(/'/g, "'\\''")}'`;

    // Move a plain-text ROUTER_PASS from an older install into the OS keychain.
    if (existing.exists && mode !== "fresh_reset") {
      const migration = await migrateEnvPassword(
        deps.secrets,
        envPath,
        existing.existingDevices,
        platform,
      );
      if (migration.status === "moved") {
        recordChange(`Moved the router password from .env into the ${migration.label}`);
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

      // Optional read-only login for reads; only offered once the admin login works.
      const previousDevice = mode === "fresh_reset" ? undefined : existing.existingDevices[0];
      const previousReadLogin =
        previousDevice?.id === routerResult.device.id ? previousDevice.readOnlyLogin : undefined;
      const readLogin = routerResult.verified
        ? await runReadLoginStep(deps, routerResult.device, previousReadLogin)
        : undefined;
      if (readLogin) {
        routerResult.device.readOnlyLogin = readLogin.login;
        knownSecrets.push(readLogin.password);
      } else if (!routerResult.verified && previousReadLogin) {
        // Saved unverified: keep the read-only login that was already set up.
        routerResult.device.readOnlyLogin = previousReadLogin;
      }

      if (mode === "fresh_reset") {
        await runFreshReset(deps, existing, configRoot);
      }

      // REQ-011: Persist devices.json (zero password fields) and 0600 .env.
      // "Update router credentials" edits the existing router, so a new name replaces the old entry.
      const renamedFrom =
        mode === "update_router" &&
        existing.existingDevices[0] &&
        existing.existingDevices[0].id !== routerResult.device.id
          ? existing.existingDevices[0].id
          : undefined;
      upsertDeviceInventory(devicesPath, routerResult.device, platform, {
        replaceId: renamedFrom,
      });
      // Record each write as soon as it lands: a Ctrl+C during the next await
      // must still list it in the cancel note.
      recordChange(`Saved router settings to ${devicesPath}`);
      if (renamedFrom) {
        await forgetRouterPasswords(deps.secrets, [renamedFrom]);
      }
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
          recordChange(`Saved the router password to the ${saved.result.label}`);
          prompts.success(`Saved router password to the ${saved.result.label}`);
          if (deps.env["ROUTER_PASS"]) {
            prompts.warn(
              "ROUTER_PASS is set in this shell. island-axi and the MCP server use it instead of the password saved in the keychain. Remove it from your shell profile (unset ROUTER_PASS) unless you want that.",
            );
          }
        } else {
          prompts.warn(
            `No OS keychain available (${saved.result.reason}). Saved the router password in the private 0600 ${envPath} instead.`,
          );
        }
      } else if (routerResult.device.authMethod === "key") {
        envUpdates["ROUTER_PASS"] = null;
        await forgetRouterPasswords(deps.secrets, [routerResult.device.id], ["admin"]);
      }
      if (readLogin) {
        const savedRead = await storeRouterPassword(
          deps.secrets,
          routerResult.device.id,
          readLogin.password,
          "read",
        );
        envUpdates["ROUTER_READ_PASS"] = savedRead.envValue;
        if (savedRead.result.location === "keychain") {
          recordChange(`Saved the read-only login password to the ${savedRead.result.label}`);
          prompts.success(`Saved the read-only login password to the ${savedRead.result.label}`);
          if (deps.env["ROUTER_READ_PASS"]) {
            prompts.warn(
              "ROUTER_READ_PASS is set in this shell and is used instead of the keychain copy. Remove it (unset ROUTER_READ_PASS) unless you want that.",
            );
          }
        } else {
          prompts.warn(
            `No OS keychain available (${savedRead.result.reason}). Saved the read-only login password in the private 0600 ${envPath} instead.`,
          );
        }
      } else if (!routerResult.device.readOnlyLogin) {
        envUpdates["ROUTER_READ_PASS"] = null;
        await forgetRouterPasswords(deps.secrets, [routerResult.device.id], ["read"]);
      }
      upsertEnvFile(envPath, envUpdates, platform);
      recordChange(`Saved router settings to ${envPath}`);
      prompts.success(`Saved router settings to ${devicesPath} and ${envPath}`);
      if (!isDefaultRoot) {
        prompts.warn(
          `island-axi reads ~/.island-router unless told otherwise. Before using it in a terminal, run: export ISLAND_DEVICE_INVENTORY='${devicesPath}'  (PowerShell: $env:ISLAND_DEVICE_INVENTORY='${devicesPath}'). AI hosts set up here already use this path.`,
        );
      }
      if (renamedFrom) {
        prompts.info(`Renamed router '${renamedFrom}' to '${routerResult.device.id}'.`);
        recordChange(`Renamed router '${renamedFrom}' to '${routerResult.device.id}'`);
      }
    }

    let aiClients: AiClientPatchResult[] = [];
    if (runClients) {
      currentStep += 1;
      prompts.print(renderStepHeader(currentStep, totalSteps, "AI Host MCP Configuration", caps));
      aiClients = await runAiClientsStep(deps, devicesPath, recordChange);
    }

    let axiHooks: AxiHooksStepResult | undefined;
    if (runHooks) {
      currentStep += 1;
      prompts.print(renderStepHeader(currentStep, totalSteps, "island-axi Agent Hooks", caps));
      axiHooks = await runAxiHooksStep(deps);
      if (axiHooks.configured) {
        recordChange("Installed island-axi SessionStart hooks");
      }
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
        onChange: recordChange,
        healthTimeoutMs: options.healthTimeoutMs,
        healthPollIntervalMs: options.healthPollIntervalMs,
      });
      knownSecrets.push(grafana.grafanaPassword);
    }

    const nextCommands = [
      axiCommand(deps.serverEntrypoint, "status"),
      axiCommand(deps.serverEntrypoint, "neighbors"),
      axiCommand(deps.serverEntrypoint, "subscribers --category iot"),
    ];
    if (grafana?.mode === "local-scaffolded" && grafana.dockerNote) {
      nextCommands.unshift(grafana.dockerNote);
    }
    if (!isDefaultRoot) {
      nextCommands.unshift(inventoryExport);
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
            verified: runRouter ? routerVerified : undefined,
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
            healthy: grafana.healthy,
            scaffoldReason: grafana.scaffoldReason,
          }
        : undefined,
      nextCommands,
    };

    prompts.print("");
    prompts.print(renderSummaryCard(summary, caps));

    return { exitCode: 0, summary };
  } catch (err) {
    if (err instanceof InstallerCancelledError) {
      if (err.externalSideEffectStarted) externalActionStarted = true;
      prompts.print(renderStatusLine("warn", formatCancelNote(), caps));
      return { exitCode: 130, cancelled: true };
    }

    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = redactSecrets(rawMsg, knownSecrets);
    writeErr(`${renderStatusLine("fail", `Installer error: ${safeMsg}`, caps)}\n`);
    return { exitCode: 1 };
  }
}
