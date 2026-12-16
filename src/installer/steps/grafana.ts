/**
 * installer/steps/grafana.ts — Opt-in Grafana observability setup supporting:
 *   (a) Local Docker Compose stack (Loki 3.4.0 + Promtail 3.4.0 + Grafana 11.5.0)
 *   (b) Connection to an existing Grafana / syslog receiver
 *   + opt-in `show history` traffic ETL panels (REQ-021)
 *   + custom operator monitoring priorities (REQ-022)
 *   + explicitly confirmed router syslog configuration via `configSyslog()` (REQ-019)
 */

import fs from "node:fs";
import path from "node:path";
import { isReadOnlyMode } from "../../core/readOnly.js";
import { SYSLOG_LEVEL_NAMES } from "../../core/syslog.js";
import { validateIp } from "../../core/validate.js";
import type { DeviceConfig } from "../../islandSsh.js";
import { resolveLocalPath } from "../../safePath.js";
import { axiCommand } from "../axiCommand.js";
import { unwrapPrompt, type FetchAdapter, type InstallerDeps } from "../prompts.js";
import {
  generateObservabilityFiles,
  parseCustomTopics,
  renderGrafanaDashboard,
  type ObservabilityTemplateOptions,
} from "../templates/observability.js";
import { redactSecrets, validatePortInput } from "./router.js";
import { atomicWriteFileSync, readComposeEnvValue, upsertEnvFile } from "./storage.js";

export interface GrafanaStepContext {
  configRoot: string;
  envPath: string;
  device?: DeviceConfig;
  routerPassword?: string;
  routerVerified: boolean;
  routerHostname?: string;
  /**
   * Called as soon as a change is made outside the installer's own config (files, containers,
   * router). `external` is true for actions that keep running or live on another machine.
   */
  onChange?: (what: string, external?: boolean) => void;
  healthTimeoutMs?: number;
  healthPollIntervalMs?: number;
}

export interface GrafanaStepResult {
  mode: "skipped" | "local-running" | "local-scaffolded" | "existing";
  url?: string;
  username?: string;
  observabilityDir?: string;
  /** True when the router confirmed it, null when a push failed or was not confirmed, false without a push. */
  syslogConfigured?: boolean | null;
  syslogTarget?: string;
  includeTrafficEtl?: boolean;
  customTopics?: string[];
  dockerNote?: string;
  grafanaPassword?: string;
  /** Local stack only: true when both Loki and Grafana answered their health probes. */
  healthy?: boolean;
  /** Why a local stack was only scaffolded, so the summary can say the real reason. */
  scaffoldReason?: "docker-unavailable" | "compose-failed";
}

const RETENTION_RE = /^\d+[hdw]$/i;

export function validateSyslogLevelInput(value: string): string | undefined {
  const trimmed = value.trim();
  if (!/^[0-7]$/.test(trimmed)) {
    return "Syslog level must be one digit from 0 (critical system failure) to 7 (verbose debug)";
  }
  return undefined;
}

export function validateRetentionInput(value: string): string | undefined {
  const trimmed = value.trim();
  if (!RETENTION_RE.test(trimmed)) {
    return "Retention period must be a duration like 7d, 14d, 30d, or 720h";
  }
  return undefined;
}

/**
 * Set in observability/.env while the saved Grafana admin password has not been applied to
 * Grafana yet (a reset failed or was postponed). Grafana still expects the password before it,
 * so later runs keep retrying the reset until it succeeds.
 */
export const GRAFANA_PASSWORD_PENDING_KEY = "ISLAND_GRAFANA_PASSWORD_PENDING";

export function validateGrafanaPasswordInput(value: string): string | undefined {
  if (value.length < 8) {
    return "Grafana admin password must be at least 8 characters";
  }
  if (value.trim().toLowerCase() === "changeme") {
    return "Please choose a non-default password (cannot be 'changeme')";
  }
  return undefined;
}

export function validateReceiverIpInput(value: string): string | undefined {
  try {
    validateIp(value.trim());
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

async function pollHttpReady(
  fetchFn: FetchAdapter,
  url: string,
  timeoutMs: number,
  pollIntervalMs: number,
  sleepFn: (ms: number) => Promise<void>,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(3000, timeoutMs));
      try {
        const res = await fetchFn(url, { signal: controller.signal });
        if (res.ok && res.status === 200) {
          return true;
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // Service still booting — retry until deadline
    }
    if (Date.now() >= deadline) {
      break;
    }
    await sleepFn(pollIntervalMs);
  }
  return false;
}

export async function runGrafanaStep(
  deps: InstallerDeps,
  ctx: GrafanaStepContext,
): Promise<GrafanaStepResult> {
  const { prompts, exec, fetch: fetchFn, router, platform, randomHex, detectLanIpv4, sleep } = deps;

  // REQ-016: Explicit opt-in defaulting to Skip (false)
  const enableGrafana = unwrapPrompt(
    prompts,
    await prompts.confirm({
      message: "Set up optional Grafana observability (Loki + Promtail + Island Router dashboard)?",
      initialValue: false,
    }),
  );

  if (!enableGrafana) {
    return { mode: "skipped" };
  }

  // REQ-017: Local Docker stack vs Existing receiver
  const deploymentMode = unwrapPrompt(
    prompts,
    await prompts.select<"local" | "existing">({
      message: "How would you like to configure Grafana observability?",
      options: [
        {
          value: "local",
          label: "Deploy local Docker stack (Loki + Promtail + Grafana)",
          hint: "Auto-provisioned Loki 3.4.0, Promtail 3.4.0 & Grafana 11.5.0",
        },
        {
          value: "existing",
          label: "Connect to an existing Grafana / syslog receiver",
          hint: "Reuse your existing centralized syslog & Grafana host",
        },
      ],
    }),
  );

  // REQ-021: Opt-in show history traffic ETL panel group
  const includeTrafficEtl = unwrapPrompt(
    prompts,
    await prompts.confirm({
      message:
        "Include `show history` network traffic ETL panels (per-device bandwidth & top destinations)?",
      initialValue: false,
    }),
  );

  // REQ-022: Custom operator monitoring priorities
  const rawTopics = unwrapPrompt(
    prompts,
    await prompts.text({
      message:
        "Any extra events, keywords, or metrics to monitor? (comma-separated, or leave blank to skip)",
      placeholder: "e.g. wireguard drops, guest vlan, wan failover",
      defaultValue: "",
    }),
  );
  const customTopics = parseCustomTopics(rawTopics);

  // REQ-020: Optional customization of syslog port, severity level, protocol, and retention
  let syslogPort = deploymentMode === "local" ? 1514 : 514;
  // 5 = informational on Island Router (6 is debug), so Loki is not flooded with debug noise.
  let syslogLevel = 5;
  let syslogProtocol: "udp" | "tcp" = "udp";
  let retentionPeriod = "30d";

  const customizeAdvanced = unwrapPrompt(
    prompts,
    await prompts.confirm({
      message: `Customize syslog port (${syslogPort}), numeric severity (${syslogLevel} = ${SYSLOG_LEVEL_NAMES[syslogLevel]}), or retention (${retentionPeriod})?`,
      initialValue: false,
    }),
  );

  if (customizeAdvanced) {
    const portRaw = unwrapPrompt(
      prompts,
      await prompts.text({
        message: "Syslog receiver port",
        placeholder: String(syslogPort),
        defaultValue: String(syslogPort),
        initialValue: String(syslogPort),
        validate: validatePortInput,
      }),
    );
    syslogPort = Number.parseInt(portRaw.trim(), 10);

    const levelRaw = unwrapPrompt(
      prompts,
      await prompts.text({
        message: "Island Router syslog level (0=critical failure, 4=warning, 5=informational, 6=debug, 7=verbose debug)",
        placeholder: String(syslogLevel),
        defaultValue: String(syslogLevel),
        initialValue: String(syslogLevel),
        validate: validateSyslogLevelInput,
      }),
    );
    syslogLevel = Number.parseInt(levelRaw.trim(), 10);

    syslogProtocol = unwrapPrompt(
      prompts,
      await prompts.select<"udp" | "tcp">({
        message: "Syslog transport protocol",
        initialValue: syslogProtocol,
        options: [
          { value: "udp", label: "UDP (default)" },
          { value: "tcp", label: "TCP" },
        ],
      }),
    );

    if (deploymentMode === "local") {
      retentionPeriod = unwrapPrompt(
        prompts,
        await prompts.text({
          message: "Loki log retention period",
          placeholder: retentionPeriod,
          defaultValue: retentionPeriod,
          initialValue: retentionPeriod,
          validate: validateRetentionInput,
        }),
      ).trim();
    }
  }

  const routerHostname = ctx.routerHostname || ctx.device?.id || "island-router";
  const obsDir = resolveLocalPath(
    path.join(ctx.configRoot, "observability"),
    "observability directory",
  );

  const templateOpts: ObservabilityTemplateOptions = {
    routerHostname,
    syslogPort,
    syslogProtocol,
    retentionPeriod,
    includeTrafficEtl,
    customTopics,
  };

  let mode: GrafanaStepResult["mode"];
  let grafanaUrl: string | undefined;
  let dockerNote: string | undefined;
  let receiverIp: string;
  let grafanaPassword: string | undefined;
  let healthy: boolean | undefined;
  let scaffoldReason: GrafanaStepResult["scaffoldReason"];

  if (deploymentMode === "local") {
    // REQ-018: Non-default Grafana admin password (never hardcoded "changeme").
    // Grafana only reads the admin password the first time it creates its data volume, so a
    // re-run keeps the saved password unless the user explicitly asks for a new one.
    const savedEnvPath = path.join(obsDir, ".env");
    const savedPassword = readComposeEnvValue(savedEnvPath, "GRAFANA_ADMIN_PASSWORD");
    const savedPending =
      savedPassword !== undefined &&
      readComposeEnvValue(savedEnvPath, GRAFANA_PASSWORD_PENDING_KEY) === "1";
    const passMode = unwrapPrompt(
      prompts,
      await prompts.select<"keep" | "generate" | "custom">({
        message: "Grafana admin password (saved in 0600 observability/.env, never hardcoded)",
        initialValue: savedPassword ? "keep" : "generate",
        options: [
          ...(savedPassword
            ? [
                {
                  value: "keep" as const,
                  label: savedPending
                    ? "Keep the saved Grafana admin password and apply it now (recommended)"
                    : "Keep the current Grafana admin password (recommended)",
                },
              ]
            : []),
          {
            value: "generate",
            label: savedPassword
              ? "Set a new random password"
              : "Auto-generate strong random password (recommended)",
          },
          {
            value: "custom",
            label: savedPassword ? "Set a new custom password" : "Enter a custom password",
          },
        ],
      }),
    );

    if (passMode === "keep" && savedPassword) {
      grafanaPassword = savedPassword;
    } else if (passMode === "generate") {
      grafanaPassword = `isl-${randomHex(12)}`;
    } else {
      grafanaPassword = unwrapPrompt(
        prompts,
        await prompts.password({
          message: "Enter Grafana admin password (min 8 chars, not 'changeme')",
          validate: validateGrafanaPasswordInput,
        }),
      );
    }

    // A pending password still needs the reset even when the user keeps it.
    const passwordChanged =
      savedPassword !== undefined && (savedPending || grafanaPassword !== savedPassword);
    let passwordApplied = false;

    // Generate and atomically write all observability stack files
    const generated = generateObservabilityFiles(templateOpts);
    fs.mkdirSync(obsDir, { recursive: true });

    // Persist password in 0600 observability/.env (isolated from router credentials in ctx.envPath)
    const obsEnvPath = resolveLocalPath(path.join(obsDir, ".env"), "observability .env");
    upsertEnvFile(
      obsEnvPath,
      {
        GRAFANA_ADMIN_PASSWORD: grafanaPassword,
        GF_SECURITY_ADMIN_PASSWORD: grafanaPassword,
        // Stays set until Grafana accepts the new password, so the next run retries.
        [GRAFANA_PASSWORD_PENDING_KEY]: passwordChanged ? "1" : null,
      },
      platform,
      "compose",
    );
    for (const [relPath, content] of Object.entries(generated)) {
      const target = resolveLocalPath(path.join(obsDir, relPath), `observability file ${relPath}`);
      atomicWriteFileSync(target, content, { platform });
    }
    if (includeTrafficEtl) {
      fs.mkdirSync(path.join(obsDir, "traffic-data"), { recursive: true });
    }
    ctx.onChange?.(`Wrote Grafana stack files to ${obsDir}`);

    // Verify Docker & Docker Compose availability (REQ-ERR-003)
    const dockerSpin = prompts.spinner();
    dockerSpin.start("Checking Docker Engine & Compose availability...");
    const dockerInfo = await exec.exec("docker", ["info"], { timeoutMs: 10_000 });
    const composeVer =
      dockerInfo.exitCode === 0
        ? await exec.exec("docker", ["compose", "version"], { timeoutMs: 10_000 })
        : { stdout: "", stderr: "", exitCode: 1 };

    if (dockerInfo.exitCode !== 0 || composeVer.exitCode !== 0) {
      const reason =
        dockerInfo.exitCode !== 0
          ? dockerInfo.stderr.trim() || "Docker daemon is not running or docker binary not found"
          : composeVer.stderr.trim() || "docker compose plugin not available";
      dockerSpin.stop(`Docker unavailable: ${reason}`, "warn");
      prompts.warn(
        `All observability manifests were written to ${obsDir}. Start the stack manually once Docker is running:`,
      );
      prompts.info(`  cd ${obsDir} && docker compose up -d`);
      mode = "local-scaffolded";
      scaffoldReason = "docker-unavailable";
      grafanaUrl = "http://localhost:3000";
      dockerNote = `cd ${obsDir} && docker compose up -d`;
    } else {
      dockerSpin.stop("Docker & Docker Compose ready", "pass");

      // Mark external side effect before starting containers (REQ-008)
      ctx.onChange?.(`Started Docker Compose in ${obsDir} (containers keep running)`, true);

      const upSpin = prompts.spinner();
      upSpin.start("Starting Loki, Promtail & Grafana via `docker compose up -d`...");
      const upRes = await exec.exec("docker", ["compose", "up", "-d"], {
        cwd: obsDir,
        timeoutMs: 120_000,
      });

      if (upRes.exitCode !== 0) {
        const upErr = upRes.stderr.trim() || upRes.stdout.trim() || "docker compose up failed";
        upSpin.stop(`Docker Compose failed: ${upErr}`, "warn");
        mode = "local-scaffolded";
        scaffoldReason = "compose-failed";
        grafanaUrl = "http://localhost:3000";
        dockerNote = `cd ${obsDir} && docker compose up -d`;
      } else {
        upSpin.stop("Observability containers started", "pass");

        const healthTimeoutMs = ctx.healthTimeoutMs ?? 60_000;
        const pollMs = ctx.healthPollIntervalMs ?? 1_500;
        const healthSpin = prompts.spinner();
        healthSpin.start("Verifying Loki (:3100/ready) and Grafana (:3000/api/health)...");

        const [lokiOk, grafanaOk] = await Promise.all([
          pollHttpReady(fetchFn, "http://localhost:3100/ready", healthTimeoutMs, pollMs, sleep),
          pollHttpReady(
            fetchFn,
            "http://localhost:3000/api/health",
            healthTimeoutMs,
            pollMs,
            sleep,
          ),
        ]);

        healthy = lokiOk && grafanaOk;
        if (lokiOk && grafanaOk) {
          healthSpin.stop("Loki and Grafana health probes returned HTTP 200", "pass");
          mode = "local-running";
        } else {
          const detail = `Loki=${lokiOk ? "OK" : "pending"}, Grafana=${grafanaOk ? "OK" : "pending"}`;
          healthSpin.stop(`Containers started; health probes still warming up (${detail})`, "warn");
          mode = "local-running";
        }
        grafanaUrl = "http://localhost:3000";

        if (passwordChanged && grafanaOk) {
          passwordApplied = await resetGrafanaAdminPassword(deps, obsDir, grafanaPassword);
          if (passwordApplied) {
            upsertEnvFile(obsEnvPath, { [GRAFANA_PASSWORD_PENDING_KEY]: null }, platform, "compose");
          }
        }
      }
    }

    if (passwordChanged && !passwordApplied) {
      prompts.warn(
        `Grafana keeps its earlier admin password until it is reset. Once Grafana is running, run in ${obsDir}: docker compose exec grafana grafana cli admin reset-admin-password --password-from-stdin  (and paste GRAFANA_ADMIN_PASSWORD from observability/.env). The next installer run also tries again.`,
      );
    }

    // Suggest detected LAN IPv4 address for router syslog forwarding (ASM-002 / RSK-003)
    const suggestedLanIp = detectLanIpv4();
    receiverIp = unwrapPrompt(
      prompts,
      await prompts.text({
        message: "LAN IPv4 address of this host (reachable from the Island Router for syslog)",
        placeholder: suggestedLanIp,
        defaultValue: suggestedLanIp,
        initialValue: suggestedLanIp,
        validate: validateReceiverIpInput,
      }),
    ).trim();
  } else {
    // Existing Grafana / syslog receiver flow
    mode = "existing";

    receiverIp = unwrapPrompt(
      prompts,
      await prompts.text({
        message: "Existing syslog receiver IPv4 address",
        placeholder: "192.0.2.50",
        validate: validateReceiverIpInput,
      }),
    ).trim();

    const enteredUrl = unwrapPrompt(
      prompts,
      await prompts.text({
        message: "Existing Grafana URL (optional, for summary card)",
        placeholder: `http://${receiverIp}:3000`,
        defaultValue: "",
      }),
    ).trim();
    grafanaUrl = enteredUrl || undefined;

    // Export tailored Grafana dashboard JSON for easy import into existing Grafana
    fs.mkdirSync(obsDir, { recursive: true });
    const dashboardPath = resolveLocalPath(
      path.join(obsDir, "island-router-overview.json"),
      "Grafana dashboard export",
    );
    atomicWriteFileSync(dashboardPath, renderGrafanaDashboard(templateOpts), { platform });
    ctx.onChange?.(`Wrote ${dashboardPath}`);
    prompts.success(`Exported customizable Grafana starter dashboard to ${dashboardPath}`);
  }

  const syslogTarget = `${receiverIp}:${syslogPort} (${syslogProtocol}, level ${syslogLevel} - ${SYSLOG_LEVEL_NAMES[syslogLevel] ?? "info"})`;
  let syslogConfigured: boolean | null = false;

  const pushLaterCommand = axiCommand(
    deps.serverEntrypoint,
    `configure set-syslog --server-ip ${receiverIp} --port ${syslogPort} --level ${syslogLevel} --protocol ${syslogProtocol} --confirm`,
  );

  // REQ-019: Request explicit confirmation before mutating Island Router syslog via configSyslog()
  if (ctx.device && ctx.routerVerified && isReadOnlyMode()) {
    prompts.info(
      `ISLAND_READ_ONLY is on, so the router syslog push was skipped and nothing was changed on the router. After turning it off, push it with: ${pushLaterCommand}`,
    );
  } else if (ctx.device && ctx.routerVerified) {
    const confirmPush = unwrapPrompt(
      prompts,
      await prompts.confirm({
        message: `Push syslog config to router '${ctx.device.id}' -> ${syslogTarget} and run 'write memory'?`,
        initialValue: false,
      }),
    );

    if (confirmPush) {
      ctx.onChange?.(
        `Sent syslog settings to router '${ctx.device.id}' and ran write memory`,
        true,
      );
      const syslogSpin = prompts.spinner();
      syslogSpin.start(`Configuring syslog on ${ctx.device.id} via core configSyslog()...`);
      try {
        const res = await router.configureSyslog(
          ctx.device,
          {
            serverIp: receiverIp,
            port: syslogPort,
            level: syslogLevel,
            protocol: syslogProtocol,
          },
          ctx.routerPassword,
        );
        syslogConfigured = res.configured;
        if (res.configured && res.verified) {
          syslogSpin.stop(`Router syslog configured & saved (${res.server_ip}, level ${res.level})`, "pass");
        } else {
          syslogSpin.stop(`Router syslog push: ${res.warning ?? "not confirmed. Check the router."}`, "warn");
        }
      } catch (err) {
        syslogConfigured = null;
        const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err), [
          ctx.routerPassword,
          grafanaPassword,
        ]);
        syslogSpin.stop(`Router syslog push failed: ${safeMsg}`, "warn");
        prompts.info(
          `You can apply it later via: ${pushLaterCommand}`,
        );
      }
    } else {
      prompts.info("Skipped router syslog write — zero changes were made on the Island Router.");
    }
  } else {
    prompts.info(
      `Router SSH was not verified in this session. Push syslog later with: ${pushLaterCommand}`,
    );
  }

  return {
    mode,
    url: grafanaUrl,
    username: deploymentMode === "local" ? "admin" : undefined,
    observabilityDir: obsDir,
    syslogConfigured,
    syslogTarget,
    includeTrafficEtl,
    customTopics,
    dockerNote,
    grafanaPassword,
    healthy,
    scaffoldReason,
  };
}

/**
 * Apply a new admin password to a Grafana that already has a data volume. The password
 * goes over stdin so it never appears in the process list.
 */
async function resetGrafanaAdminPassword(
  deps: InstallerDeps,
  obsDir: string,
  password: string,
): Promise<boolean> {
  const spin = deps.prompts.spinner();
  spin.start("Applying the new Grafana admin password...");
  const res = await deps.exec.exec(
    "docker",
    [
      "compose",
      "exec",
      "-T",
      "grafana",
      "grafana",
      "cli",
      "admin",
      "reset-admin-password",
      "--password-from-stdin",
    ],
    { cwd: obsDir, timeoutMs: 60_000, input: password },
  );
  if (res.exitCode === 0) {
    spin.stop("Grafana admin password updated", "pass");
    return true;
  }
  const detail = redactSecrets(res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`, [
    password,
  ]);
  spin.stop(`Could not update the Grafana admin password: ${detail}`, "warn");
  return false;
}
