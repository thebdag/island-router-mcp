/**
 * installer/prompts.ts — Injectable prompt, execution, HTTP fetch, router, and hook adapters.
 * Decouples interactive I/O from provisioning logic for deterministic Vitest testing and
 * future headless CLI flag support (REQ-NFR-004).
 */

import * as clack from "@clack/prompts";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import os from "node:os";
import { promisify } from "node:util";
import { installSessionStartHooks, sessionStartHookStatus } from "axi-sdk-js";
import { auditWriteAttempt } from "../core/audit.js";
import { configSyslog } from "../core/configure.js";
import { assertWritesAllowed } from "../core/readOnly.js";
import type { SecretStore } from "../credentialStore.js";
import { withSession } from "../core/session.js";
import { runCommand, type DeviceConfig } from "../islandSsh.js";
import { parseVersion, type VersionInfo } from "../parsers/system.js";
import {
  formatElapsed,
  getSymbols,
  renderStatusLine,
  type TerminalCapabilities,
} from "./ui.js";

const execFileAsync = promisify(execFile);

/** Thrown when the operator cancels setup via Ctrl+C or Esc. */
export class InstallerCancelledError extends Error {
  readonly externalSideEffectStarted: boolean;

  constructor(message = "Setup cancelled by operator", externalSideEffectStarted = false) {
    super(message);
    this.name = "InstallerCancelledError";
    this.externalSideEffectStarted = externalSideEffectStarted;
  }
}

export interface TextPromptOptions {
  message: string;
  placeholder?: string;
  defaultValue?: string;
  initialValue?: string;
  validate?: (value: string) => string | Error | undefined;
}

export interface PasswordPromptOptions {
  message: string;
  mask?: string;
  validate?: (value: string) => string | Error | undefined;
}

export interface ConfirmPromptOptions {
  message: string;
  active?: string;
  inactive?: string;
  initialValue?: boolean;
}

export interface SelectOption<T extends string> {
  value: T;
  label: string;
  hint?: string;
}

export interface SelectPromptOptions<T extends string> {
  message: string;
  options: SelectOption<T>[];
  initialValue?: T;
}

export interface MultiSelectPromptOptions<T extends string> {
  message: string;
  options: SelectOption<T>[];
  initialValues?: T[];
  required?: boolean;
}

export interface SpinnerHandle {
  start(message: string): void;
  message(message: string): void;
  stop(message: string, status?: "pass" | "warn" | "fail"): void;
}

export interface PromptAdapter {
  text(opts: TextPromptOptions): Promise<string | symbol>;
  password(opts: PasswordPromptOptions): Promise<string | symbol>;
  confirm(opts: ConfirmPromptOptions): Promise<boolean | symbol>;
  select<T extends string>(opts: SelectPromptOptions<T>): Promise<T | symbol>;
  multiselect<T extends string>(opts: MultiSelectPromptOptions<T>): Promise<T[] | symbol>;
  spinner(): SpinnerHandle;
  print(line: string): void;
  info(message: string): void;
  success(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  note(message: string, title?: string): void;
  isCancel(value: unknown): value is symbol;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface ExecAdapter {
  exec(
    command: string,
    args: string[],
    opts?: {
      cwd?: string;
      timeoutMs?: number;
      env?: NodeJS.ProcessEnv;
      /** Written to the child's stdin, so secrets never appear in the process list. */
      input?: string;
    },
  ): Promise<ExecResult>;
}

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export type FetchAdapter = (
  url: string,
  init?: { signal?: AbortSignal },
) => Promise<FetchResponseLike>;

export interface SyslogPushOptions {
  serverIp: string;
  port: number;
  level: number;
  protocol: "udp" | "tcp";
}

export interface RouterAdapter {
  testConnection(device: DeviceConfig, password?: string): Promise<VersionInfo>;
  configureSyslog(
    device: DeviceConfig,
    opts: SyslogPushOptions,
    password?: string,
  ): Promise<Awaited<ReturnType<typeof configSyslog>>>;
}

export interface AxiHooksInstallResult {
  claude: boolean;
  codex: boolean;
  opencode: boolean;
  /** Messages reported by axi-sdk-js while writing hook files. */
  errors: string[];
}

export interface AxiHooksAdapter {
  installHooks(o: { execPath: string; homeDir: string }): AxiHooksInstallResult;
}

export interface InstallerDeps {
  prompts: PromptAdapter;
  exec: ExecAdapter;
  fetch: FetchAdapter;
  router: RouterAdapter;
  axiHooks: AxiHooksAdapter;
  caps: TerminalCapabilities;
  homeDir: string;
  cwd: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  now: () => Date;
  version: string;
  serverEntrypoint: string;
  randomHex: (bytes: number) => string;
  detectLanIpv4: () => string;
  sleep: (ms: number) => Promise<void>;
  /** OS keychain for the router password; `undefined` means use `.env` only. */
  secrets: SecretStore | undefined;
}

/** Throw InstallerCancelledError if a prompt returned a cancellation symbol. */
export function unwrapPrompt<T>(
  prompts: PromptAdapter,
  value: T | symbol,
  externalSideEffectStarted = false,
): T {
  if (prompts.isCancel(value)) {
    throw new InstallerCancelledError("Setup cancelled by operator", externalSideEffectStarted);
  }
  return value as T;
}

/** clack 1.x passes `string | undefined` to validators; normalize to string. */
function wrapValidate<
  O extends { validate?: (value: string) => string | Error | undefined },
>(opts: O) {
  const { validate, ...rest } = opts;
  return {
    ...rest,
    validate: validate ? (value: string | undefined) => validate(value ?? "") : undefined,
  };
}

/** Default interactive prompt adapter backed by @clack/prompts. */
export function createClackPromptAdapter(caps: TerminalCapabilities): PromptAdapter {
  return {
    text: (opts) => clack.text(wrapValidate(opts)),
    password: (opts) => clack.password(wrapValidate(opts)),
    confirm: (opts) => clack.confirm(opts),
    select: <T extends string>(opts: SelectPromptOptions<T>) =>
      clack.select({
        message: opts.message,
        options: opts.options as clack.Option<T>[],
        initialValue: opts.initialValue,
      }),
    multiselect: <T extends string>(opts: MultiSelectPromptOptions<T>) =>
      clack.multiselect({
        message: opts.message,
        options: opts.options as clack.Option<T>[],
        initialValues: opts.initialValues,
        required: opts.required,
      }),
    spinner: () => {
      const s = clack.spinner();
      let startedAt = Date.now();
      return {
        start: (msg: string) => {
          startedAt = Date.now();
          s.start(msg);
        },
        message: (msg: string) => {
          s.message(msg);
        },
        stop: (msg: string, status: "pass" | "warn" | "fail" = "pass") => {
          const elapsed = formatElapsed(Date.now() - startedAt);
          const sym = getSymbols(caps.isUnicode);
          const icon =
            status === "pass" ? sym.pass : status === "warn" ? sym.warn : sym.fail;
          const text = `${icon} ${msg} (${elapsed})`;
          if (status === "fail") s.error(text);
          else s.stop(text);
        },
      };
    },
    print: (line: string) => {
      process.stdout.write(`${line}\n`);
    },
    info: (message: string) => {
      clack.log.info(message);
    },
    success: (message: string) => {
      clack.log.success(message);
    },
    warn: (message: string) => {
      clack.log.warn(message);
    },
    error: (message: string) => {
      clack.log.error(message);
    },
    note: (message: string, title?: string) => {
      if (caps.isUnicode && caps.columns >= 80) {
        clack.note(message, title);
      } else {
        process.stdout.write(`${renderStatusLine("info", title ?? "Note", caps)}\n${message}\n`);
      }
    },
    isCancel: (value: unknown): value is symbol => clack.isCancel(value),
  };
}

/** Default ExecAdapter using child_process.execFile (no shell injection). */
export function createDefaultExecAdapter(): ExecAdapter {
  return {
    async exec(command, args, opts) {
      try {
        const pending = execFileAsync(command, args, {
          cwd: opts?.cwd,
          timeout: opts?.timeoutMs ?? 60_000,
          env: opts?.env ?? process.env,
          encoding: "utf8",
        });
        if (opts?.input !== undefined) {
          pending.child.stdin?.end(opts.input);
        }
        const res = await pending;
        return {
          stdout: res.stdout ?? "",
          stderr: res.stderr ?? "",
          exitCode: 0,
        };
      } catch (err: unknown) {
        const e = err as {
          stdout?: string;
          stderr?: string;
          code?: number | string;
          message?: string;
        };
        const exitCode = typeof e.code === "number" ? e.code : 1;
        return {
          stdout: typeof e.stdout === "string" ? e.stdout : "",
          stderr:
            typeof e.stderr === "string" && e.stderr.length > 0
              ? e.stderr
              : (e.message ?? String(err)),
          exitCode,
        };
      }
    },
  };
}

/** Default FetchAdapter backed by Node 20+ global fetch. */
export function createDefaultFetchAdapter(): FetchAdapter {
  return async (url, init) => {
    const res = await fetch(url, init);
    return {
      ok: res.ok,
      status: res.status,
      text: () => res.text(),
    };
  };
}

/** Default RouterAdapter reusing core `withSession`, `parseVersion`, and `configSyslog`. */
export function createDefaultRouterAdapter(): RouterAdapter {
  return {
    async testConnection(device, password) {
      return withSession(
        device,
        async (session) => {
          const raw = await runCommand(session, "show version", 2500);
          return parseVersion(raw);
        },
        password,
      );
    },
    async configureSyslog(device, opts, password) {
      const prevPass = process.env["ROUTER_PASS"];
      if (password && device.authMethod === "password") {
        process.env["ROUTER_PASS"] = password;
      }
      try {
        // Same gate and audit trail as every other write surface.
        return await auditWriteAttempt(
          {
            surface: "installer",
            deviceId: device.id,
            routerUser: device.username,
            action: "set_syslog",
            params: {
              server_ip: opts.serverIp,
              port: opts.port,
              level: opts.level,
              protocol: opts.protocol,
            },
          },
          async () => {
            assertWritesAllowed("set_syslog");
            return configSyslog(device, opts.serverIp, opts.port, opts.level, opts.protocol);
          },
        );
      } finally {
        if (password && device.authMethod === "password") {
          if (prevPass === undefined) {
            delete process.env["ROUTER_PASS"];
          } else {
            process.env["ROUTER_PASS"] = prevPass;
          }
        }
      }
    },
  };
}

/** Default AxiHooksAdapter reusing axi-sdk-js `installSessionStartHooks`. */
export function createDefaultAxiHooksAdapter(): AxiHooksAdapter {
  return {
    installHooks(o) {
      const errors: string[] = [];
      installSessionStartHooks({
        marker: "island-axi",
        execPath: o.execPath,
        binaryNames: ["island-axi"],
        distEntrypoints: ["build/cli/island-axi.js"],
        homeDir: o.homeDir,
        onError: (m) => errors.push(m),
      });
      const status = sessionStartHookStatus({ marker: "island-axi", homeDir: o.homeDir });
      return {
        claude: status.claude.installed,
        codex: status.codex.installed,
        opencode: status.opencode.installed,
        errors,
      };
    },
  };
}

/** Detect the host machine's primary non-loopback LAN IPv4 address (ASM-002 / RSK-003). */
export function detectPrimaryLanIpv4(): string {
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const net of entries) {
      if (net.family === "IPv4" && !net.internal) {
        return net.address;
      }
    }
  }
  return "192.0.2.50";
}

export function defaultRandomHex(bytes: number): string {
  return crypto.randomBytes(bytes).toString("hex");
}

export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
