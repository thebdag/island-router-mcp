/**
 * Live, read-only checks against a real Island Router.
 *
 * Off unless ISLAND_LIVE_TEST=1. Never run by `npm test` or CI. Run with:
 *
 *   ISLAND_LIVE_TEST=1 npm run test:live
 *
 * Uses devices.json (ISLAND_LIVE_DEVICE picks a device id; default the first) and
 * the router password the normal way (OS keychain or ROUTER_PASS). When the device has a
 * `readOnlyLogin`, reads run as that login and the suite lists which allowed `show`
 * commands it may not run (command names only). This is the one
 * test suite that reads the real keychain. Nothing on the router is changed:
 * ISLAND_READ_ONLY is forced on and only `show` commands are sent. Assertions never
 * print router output, so a failure can't leak config or secrets into the log.
 */

import { spawn } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ALLOWED_SHOW_COMMANDS } from "../../src/allowedCommands.js";
import {
  closeAllSessions,
  configureRouterLock,
  configureSessionPool,
  dispatchConfigure,
  dispatchQuery,
  ReadOnlyModeError,
  RouterReadError,
  runRead,
  withReadSession,
  withSession,
  type QueryAction,
} from "../../src/core/index.js";
import { findCliError } from "../../src/core/cliErrors.js";
import { pooledSessionCount } from "../../src/core/session.js";
import { loadDefaultEnv, loadDevices, resolveDevice } from "../../src/devices.js";
import {
  closeSession,
  isPromptLine,
  isSubContextPrompt,
  openSession,
  probeSession,
  runCommand,
  type DeviceConfig,
  type ShellSession,
} from "../../src/islandSsh.js";

const LIVE = process.env["ISLAND_LIVE_TEST"] === "1";
// Read-only before anything else runs; inherited by the child process below.
process.env["ISLAND_READ_ONLY"] = "true";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let device: DeviceConfig;

function lines(output: string): string[] {
  return output.split("\n").map((l) => l.trim());
}

describe.skipIf(!LIVE)("live Island Router (read-only)", () => {
  beforeAll(() => {
    loadDefaultEnv();
    device = resolveDevice(loadDevices(), process.env["ISLAND_LIVE_DEVICE"] || undefined);
    configureRouterLock({ enabled: true, owner: "island-live-test" });
    configureSessionPool({ enabled: false });
  });

  afterAll(() => {
    closeAllSessions();
  });

  describe("SSH transport", () => {
    let session: ShellSession;

    beforeAll(async () => {
      session = await openSession(device);
    });

    afterAll(() => {
      closeSession(session);
    });

    it("logs in and sits at the global prompt", async () => {
      const prompt = await probeSession(session);
      expect(isPromptLine(prompt)).toBe(true);
      expect(isSubContextPrompt(prompt)).toBe(false);
    });

    it("returns at the prompt instead of waiting out the silence fallback", async () => {
      const waitMs = 8_000;
      const started = Date.now();
      const out = await runCommand(session, "show version", waitMs);
      const elapsed = Date.now() - started;
      expect(elapsed < waitMs - 1_000, `show version took ${elapsed}ms`).toBe(true);
      expect(out.length > 0).toBe(true);
    });

    it("strips the echoed command, the prompt and escape codes from output", async () => {
      const out = await runCommand(session, "show version", 3_000);
      const outLines = lines(out);
      expect(outLines.includes("show version")).toBe(false);
      expect(outLines.some((l) => isPromptLine(l))).toBe(false);
      expect(out.includes("\x1b")).toBe(false);
      expect(out.includes("\r")).toBe(false);
    });

    it("reads long output to the end without pager prompts", async () => {
      const out = await runCommand(session, "show running-config", 4_000, 120);
      expect(out.length > 100).toBe(true);
      expect(/--more--|press return/i.test(out)).toBe(false);
    });

    it("reports router errors in the reply (so writes can detect them)", async () => {
      const out = await runCommand(session, "show island-live-test-no-such-command", 3_000);
      // Only the shape is checked; the reply text itself is not printed.
      expect(findCliError(out) !== null).toBe(true);
    });
  });

  describe("read queries parse real output", () => {
    const actions: QueryAction[] = [
      "status",
      "interfaces",
      "routes",
      "logs",
      "vlans",
      "dhcp_reservations",
      "ntp",
      "history",
      "dns_redirects",
    ];

    beforeAll(() => {
      configureSessionPool({ enabled: true });
    });

    afterAll(() => {
      closeAllSessions();
      configureSessionPool({ enabled: false });
    });

    for (const action of actions) {
      it(action, async () => {
        const result = (await dispatchQuery(device, { action })) as { device_id?: string };
        expect(result.device_id).toBe(device.id);
      });
    }

    it("reuses one pooled SSH session across calls", async () => {
      closeAllSessions();
      const first = await withSession(device, async (s) => s);
      const second = await withSession(device, async (s) => s);
      expect(second === first).toBe(true);
      expect(pooledSessionCount()).toBe(1);
    });
  });

  describe("read-only login (when devices.json sets readOnlyLogin)", () => {
    it("logs in as the read-only login and reads", async (ctx) => {
      if (!device.readOnlyLogin) ctx.skip();
      const out = await withReadSession(device, async (s) => {
        expect(s.loginRole).toBe("read");
        return runRead(s, "show version", 3_000);
      });
      expect(out.length > 0).toBe(true);
    });

    it("lists allowed show commands the read-only login may not run", async (ctx) => {
      if (!device.readOnlyLogin) ctx.skip();
      const refused: string[] = [];
      await withReadSession(device, async (s) => {
        for (const cmd of ALLOWED_SHOW_COMMANDS) {
          try {
            await runRead(s, cmd, 3_000, 40);
          } catch (err) {
            if (!(err instanceof RouterReadError)) throw err;
            refused.push(cmd);
          }
        }
      });
      // Some commands fail for every login (missing arguments); keep only those admin can run.
      const adminOnly: string[] = [];
      await withSession(device, async (s) => {
        for (const cmd of refused) {
          try {
            await runRead(s, cmd, 3_000, 40);
            adminOnly.push(cmd);
          } catch (err) {
            if (!(err instanceof RouterReadError)) throw err;
          }
        }
      });
      // Command names only: never router output.
      console.info(
        adminOnly.length === 0
          ? "read-only login ran every allowed show command admin can run"
          : `read-only login was refused (admin allowed): ${adminOnly.join(", ")}`,
      );
      expect(adminOnly.includes("show version")).toBe(false);
    }, 600_000);
  });

  describe("locking", () => {
    it("serializes concurrent calls to the same router in one process", async () => {
      const spans: Array<[number, number]> = [];
      const call = () =>
        withSession(device, async (s) => {
          const start = Date.now();
          await runCommand(s, "show clock", 2_000);
          spans.push([start, Date.now()]);
        });
      await Promise.all([call(), call(), call()]);
      spans.sort((a, b) => a[0] - b[0]);
      for (let i = 1; i < spans.length; i += 1) {
        expect(spans[i]![0] >= spans[i - 1]![1]).toBe(true);
      }
    });

    it("makes a second program wait for the router (cross-process lock)", async () => {
      const coreUrl = pathToFileURL(path.resolve("build/core/index.js")).href;
      const childScript = `
        const core = await import(${JSON.stringify(coreUrl)});
        const device = JSON.parse(process.env.ISLAND_LIVE_DEVICE_JSON);
        core.configureRouterLock({ owner: "island-live-child" });
        const requestedAt = Date.now();
        const startedAt = await core.withSession(device, async () => Date.now());
        process.stdout.write(JSON.stringify({ requestedAt, startedAt }));
      `;

      let releasedAt = 0;
      let childDone!: Promise<{ code: number | null; stdout: string }>;
      await withSession(device, async (s) => {
        await runCommand(s, "show clock", 2_000);
        const child = spawn(process.execPath, ["--input-type=module", "-e", childScript], {
          env: { ...process.env, ISLAND_LIVE_DEVICE_JSON: JSON.stringify(device) },
          stdio: ["ignore", "pipe", "ignore"],
        });
        childDone = new Promise((resolve) => {
          let stdout = "";
          child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
          child.on("close", (code) => resolve({ code, stdout }));
        });
        // Hold the router long enough for the child to start and find it busy.
        await sleep(4_000);
        releasedAt = Date.now();
      });

      const { code, stdout } = await childDone;
      expect(code).toBe(0);
      const { requestedAt, startedAt } = JSON.parse(stdout) as { requestedAt: number; startedAt: number };
      expect(requestedAt < releasedAt, "child asked for the router while it was held").toBe(true);
      expect(startedAt >= releasedAt, "child ran only after the router was released").toBe(true);
    });
  });

  it("refuses writes in read-only mode without contacting the router", async () => {
    await expect(dispatchConfigure(device, { action: "set_led", led_level: 1 })).rejects.toBeInstanceOf(
      ReadOnlyModeError,
    );
  });
});

describe.runIf(!LIVE)("live Island Router suite", () => {
  it.skip("skipped: set ISLAND_LIVE_TEST=1 to run it against your router (read-only)", () => {});
});
