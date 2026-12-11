import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { InstallerDeps, PromptAdapter } from "../src/installer/prompts.js";
import {
  classifySshFailure,
  isAuthFailureMessage,
  runRouterStep,
} from "../src/installer/steps/router.js";
import { verifyHostKey } from "../src/islandSsh.js";

const CANCEL = Symbol("cancel");

const version = {
  firmware: "4.1",
  model: "",
  serialNumber: "",
  uptime: "",
  buildDate: "",
  hostname: "Router",
  raw: "",
};

function harness(answers: unknown[]) {
  let idx = 0;
  const logs: string[] = [];
  const selectInitials: unknown[] = [];
  const next = <T>(validate?: (v: string) => string | Error | undefined): T => {
    if (idx >= answers.length) throw new Error(`Scripted prompts exhausted at ${idx}`);
    const val = answers[idx++] as T;
    if (typeof val === "string" && validate) {
      const err = validate(val);
      if (err) throw new Error(`rejected '${val}': ${err}`);
    }
    return val;
  };
  const prompts: PromptAdapter = {
    text: async (o) => next(o.validate),
    password: async (o) => next(o.validate),
    confirm: async () => next(),
    select: async (o) => {
      selectInitials.push(o.initialValue);
      return next();
    },
    multiselect: async () => next(),
    spinner: () => ({
      start: (m) => logs.push(`start:${m}`),
      message: () => {},
      stop: (m, status) => logs.push(`stop:${status ?? "pass"}:${m}`),
    }),
    print: (l) => logs.push(l),
    info: (m) => logs.push(m),
    success: (m) => logs.push(m),
    warn: (m) => logs.push(m),
    error: (m) => logs.push(m),
    note: (m) => logs.push(m),
    isCancel: (v): v is symbol => v === CANCEL,
  };
  return { prompts, logs, selectInitials };
}

const PASSWORD_ANSWERS = ["island-edge-1", "192.168.2.1", "22", "admin", "password", "Pass!1", "Primary"];

describe("classifySshFailure", () => {
  const hostKeyUnknown = verifyHostKey({ host: "192.168.2.1", port: 22 }, crypto.randomBytes(51), {
    knownHostsPaths: [],
    insecureOptIn: false,
  }).reason!;
  const hostKeyPinnedMismatch = verifyHostKey(
    { host: "192.168.2.1", port: 22, hostKeyFingerprint: `SHA256:${crypto.randomBytes(32).toString("base64")}` },
    crypto.randomBytes(51),
    { knownHostsPaths: [], insecureOptIn: false },
  ).reason!;

  const table: Array<[string, string, "password" | "key", string]> = [
    ["unknown host key", hostKeyUnknown, "password", "host_key_unknown"],
    ["pinned fingerprint mismatch", hostKeyPinnedMismatch, "password", "host_key_mismatch"],
    ["revoked host key", "SSH host key for h:22 (SHA256:x) is marked @revoked in known_hosts.", "password", "host_key_mismatch"],
    ["missing key file", "ENOENT: no such file or directory, open '/home/u/.ssh/id_ed25519'", "key", "key_file_missing"],
    ["encrypted key", "Encrypted private OpenSSH key detected, but no passphrase given", "key", "key_encrypted"],
    ["unsupported key", "Cannot parse privateKey: Unsupported key format", "key", "key_unreadable"],
    ["rejected key", "All configured authentication methods failed", "key", "key_rejected"],
    ["rejected password", "All configured authentication methods failed", "password", "auth"],
    ["handshake timeout", "Timed out while waiting for handshake", "password", "unreachable"],
  ];

  it.each(table)("%s", (_name, message, authMethod, expected) => {
    expect(classifySshFailure(message, authMethod)).toBe(expected);
  });

  it("keeps isAuthFailureMessage exported", () => {
    expect(isAuthFailureMessage("All configured authentication methods failed")).toBe(true);
  });
});

describe("runRouterStep SSH failure guidance", () => {
  it("explains an untrusted host key instead of blaming reachability", async () => {
    const reason = verifyHostKey({ host: "192.168.2.1", port: 22 }, crypto.randomBytes(51), {
      knownHostsPaths: [],
      insecureOptIn: false,
    }).reason!;
    const h = harness([...PASSWORD_ANSWERS, "save_unverified"]);
    const router = { testConnection: vi.fn().mockRejectedValue(new Error(reason)), configureSyslog: vi.fn() };

    const res = await runRouterStep({
      prompts: h.prompts,
      router,
      secrets: undefined,
      serverEntrypoint: "/opt/island-router-mcp/build/server.js",
      now: () => new Date(0),
      sleep: async () => {},
    } as unknown as InstallerDeps);

    const out = h.logs.join("\n");
    expect(res.verified).toBe(false);
    expect(out).toContain("not trusted on this computer");
    expect(out).toContain("ssh -p 22 admin@192.168.2.1");
    expect(out).not.toContain("Could not reach");
    expect(h.selectInitials).toEqual(["password", "retry"]);
  });

  it("waits out the 60 s login cooldown before retrying and defaults to Re-enter", async () => {
    const events: string[] = [];
    const h = harness([...PASSWORD_ANSWERS, "retry"]);
    const router = {
      testConnection: vi
        .fn()
        .mockImplementationOnce(async () => {
          events.push("test1");
          throw new Error("All configured authentication methods failed");
        })
        .mockImplementationOnce(async () => {
          events.push("test2");
          return version;
        }),
      configureSyslog: vi.fn(),
    };
    const sleep = vi.fn(async (ms: number) => {
      events.push(`sleep:${ms}`);
    });

    const res = await runRouterStep({
      prompts: h.prompts,
      router,
      secrets: undefined,
      serverEntrypoint: "/opt/island-router-mcp/build/server.js",
      now: () => new Date(1_000_000),
      sleep,
    } as unknown as InstallerDeps);

    expect(res.verified).toBe(true);
    expect(events).toEqual(["test1", "sleep:60000", "test2"]);
    // auth method select, then the proceed menu after the failed login
    expect(h.selectInitials).toEqual(["password", "reenter"]);
    expect(h.logs.join("\n")).toContain("Waiting 60 s for the router's login cooldown");
  });

  it("does not wait when the cooldown has already passed", async () => {
    let nowMs = 1_000_000;
    const h = harness([...PASSWORD_ANSWERS, "retry"]);
    const router = {
      testConnection: vi
        .fn()
        .mockRejectedValueOnce(new Error("All configured authentication methods failed"))
        .mockResolvedValueOnce(version),
      configureSyslog: vi.fn(),
    };
    const sleep = vi.fn(async () => {});
    // The user takes 90 s to answer the menu.
    const origSelect = h.prompts.select;
    h.prompts.select = (async (o: Parameters<typeof origSelect>[0]) => {
      nowMs += 90_000;
      return origSelect(o);
    }) as typeof origSelect;

    await runRouterStep({
      prompts: h.prompts,
      router,
      secrets: undefined,
      serverEntrypoint: "/opt/island-router-mcp/build/server.js",
      now: () => new Date(nowMs),
      sleep,
    } as unknown as InstallerDeps);

    expect(sleep).not.toHaveBeenCalled();
  });
});
