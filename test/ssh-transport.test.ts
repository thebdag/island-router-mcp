import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { Client, ClientChannel } from "ssh2";
import {
  cleanTerminalOutput,
  isPromptLine,
  isSubContextPrompt,
  matchTrailingPrompt,
  probeSession,
  readUntilPrompt,
  runCommand,
  runCommands,
  SshCommandTimeoutError,
  SshSessionClosedError,
  stripAnsi,
  stripCommandEcho,
  type ShellSession,
} from "../src/islandSsh.js";

type MockChannel = EventEmitter & { write: ReturnType<typeof vi.fn> };

/**
 * Mock ClientChannel. `respond(cmd)` returns the chunks the "router" sends back
 * for each written line; return [] to stay silent.
 */
function createSession(respond: (written: string) => string[] = (w) => [`${w}Router#`]) {
  const channel = new EventEmitter() as MockChannel;
  const conn = new EventEmitter();
  channel.write = vi.fn((data: string) => {
    const chunks = respond(data);
    let delay = 0;
    for (const chunk of chunks) {
      delay += 5;
      setTimeout(() => channel.emit("data", Buffer.from(chunk)), delay);
    }
    return true;
  });
  const session: ShellSession = {
    conn: conn as unknown as Client,
    channel: channel as unknown as ClientChannel,
  };
  return { session, channel, conn };
}

function listenerTotal(emitter: EventEmitter): number {
  return ["data", "close", "end", "error"].reduce(
    (sum, event) => sum + emitter.listenerCount(event),
    0,
  );
}

describe("prompt-driven reading", () => {
  it("returns as soon as the prompt appears instead of waiting for the silence timer", async () => {
    const { session } = createSession(() => ["show version\r\n", "Island Router 4.1.0\r\n", "Router#"]);
    const started = Date.now();
    const out = await runCommand(session, "show version", 5_000);
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(out).toBe("Island Router 4.1.0");
  });

  it("recognizes interface-context prompts", async () => {
    const { session } = createSession(() => ["parent en2\r\n", "Router(vlan10)#"]);
    const started = Date.now();
    expect(await runCommand(session, "parent en2", 5_000)).toBe("");
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it("keeps reading when more data follows a prompt-looking chunk boundary", async () => {
    const { session } = createSession(() => [
      "show running-config\r\nhostname lab\r\nRouter#",
      "\r\nntp pool.ntp.org\r\nRouter#",
    ]);
    const out = await runCommand(session, "show running-config", 5_000);
    expect(out).toContain("hostname lab");
    expect(out).toContain("ntp pool.ntp.org");
  });

  it("falls back to the silence timer when the prompt is not recognized", async () => {
    const { session } = createSession(() => ["show clock\r\n12:00 UTC\r\n[weird prompt] %"]);
    const out = await runCommand(session, "show clock", 100);
    expect(out).toContain("12:00 UTC");
  });

  it("dismisses pager prompts and strips them from the output", async () => {
    let calls = 0;
    const { session, channel } = createSession((written) => {
      calls += 1;
      if (calls === 1) return [`${written.trim()}\r\nline one\r\n--More--`];
      return ["\r          \rline two\r\nRouter#"];
    });
    const out = await runCommand(session, "show log", 5_000);
    expect(channel.write).toHaveBeenCalledWith(" ");
    expect(out).toBe("line one\nline two");
  });

  it("rejects when the pager limit is exceeded and marks the session broken", async () => {
    const { session } = createSession(() => ["--More--"]);
    await expect(runCommand(session, "show log", 5_000, 2)).rejects.toThrow("exceeded 2 pager pages");
    expect(session.broken).toBe(true);
  });

  it("requirePrompt ignores long pauses and waits for the prompt (firmware update)", async () => {
    const { session, channel } = createSession(() => []);
    channel.write.mockImplementation((data: string) => {
      setTimeout(() => channel.emit("data", Buffer.from(`${data}Downloading... 40%\r\n`)), 5);
      // A pause far longer than waitMs, then the rest of the output and the prompt.
      setTimeout(() => channel.emit("data", Buffer.from("Installed 4.2.0\r\nRouter#")), 250);
      return true;
    });
    const out = await runCommand(session, "update", 50, 30, { timeoutMs: 5_000, requirePrompt: true });
    expect(out).toContain("Installed 4.2.0");
  });

  it("requirePrompt fails at the hard timeout instead of reporting a silent pause as done", async () => {
    const { session } = createSession((w) => [`${w}Downloading... 40%\r\n`]);
    await expect(
      runCommand(session, "update", 20, 30, { timeoutMs: 150, requirePrompt: true }),
    ).rejects.toBeInstanceOf(SshCommandTimeoutError);
    expect(session.broken).toBe(true);
  });

  it("rejects on the hard timeout when no prompt ever arrives", async () => {
    const { session } = createSession(() => []);
    await expect(
      readUntilPrompt(session, { label: "show stats", idleMs: 0, timeoutMs: 80, send: "show stats\n" }),
    ).rejects.toBeInstanceOf(SshCommandTimeoutError);
    expect(session.broken).toBe(true);
  });
});

describe("channel lifecycle safety", () => {
  it("rejects immediately when the channel closes mid-read and removes its listeners", async () => {
    const { session, channel } = createSession(() => []);
    const baseline = listenerTotal(channel);
    const pending = runCommand(session, "show version", 10_000);
    setTimeout(() => {
      channel.emit("data", Buffer.from("partial out"));
      channel.emit("close");
    }, 10);
    const started = Date.now();
    await expect(pending).rejects.toBeInstanceOf(SshSessionClosedError);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(session.closed).toBe(true);
    expect(listenerTotal(channel)).toBe(baseline);
  });

  it("rejects with a clear error when the channel emits an error", async () => {
    const { session, channel } = createSession(() => []);
    const pending = runCommand(session, "write memory", 10_000);
    setTimeout(() => channel.emit("error", new Error("ECONNRESET")), 10);
    await expect(pending).rejects.toThrow(/SSH session error while waiting for output of 'write memory': ECONNRESET/);
    expect(session.closed).toBe(true);
  });

  it("rejects when the underlying connection closes", async () => {
    const { session, conn } = createSession(() => []);
    const pending = runCommand(session, "show version", 10_000);
    setTimeout(() => conn.emit("close"), 10);
    await expect(pending).rejects.toBeInstanceOf(SshSessionClosedError);
  });

  it("refuses to write to a session that is already closed", async () => {
    const { session, channel } = createSession();
    session.closed = true;
    await expect(runCommand(session, "show version")).rejects.toBeInstanceOf(SshSessionClosedError);
    expect(channel.write).not.toHaveBeenCalled();
  });

  it("rejects when the write itself throws", async () => {
    const { session, channel } = createSession();
    channel.write = vi.fn(() => {
      throw new Error("write after end");
    });
    await expect(runCommand(session, "show version", 10_000)).rejects.toThrow("write after end");
    expect(listenerTotal(channel)).toBe(0);
  });

  it("leaves no listeners behind after many successful commands", async () => {
    const { session, channel } = createSession();
    for (let i = 0; i < 5; i += 1) {
      await runCommand(session, "show version", 1_000);
    }
    expect(listenerTotal(channel)).toBe(0);
  });
});

describe("ANSI and echo stripping", () => {
  it("strips CSI, OSC, and charset escape sequences", () => {
    expect(stripAnsi("\x1b[1;32mgreen\x1b[0m \x1b]0;title\x07x \x1b(Bok \x1b=")).toBe("green x ok ");
  });

  it("applies backspaces and carriage-return overwrites", () => {
    expect(cleanTerminalOutput("abc\b\bd\r\nxx\ryy\r\n")).toBe("ad\nyy\n");
    // Backspaces never cross a newline; extra ones are dropped. CR runs before LF collapse.
    expect(cleanTerminalOutput("a\n\b\bb")).toBe("a\nb");
    expect(cleanTerminalOutput("ok\r\r\r\nnext")).toBe("ok\nnext");
  });

  it("strips ANSI before matching the echo and prompt lines", () => {
    const raw =
      "\x1b[1mshow version\x1b[0m\r\n" +
      "\x1b[33mIsland Router 4.1.0\x1b[0m\r\n" +
      "\x1b[32mRouter#\x1b[0m ";
    expect(stripCommandEcho(raw, "show version")).toBe("Island Router 4.1.0");
  });

  it("strips an echo that shares a line with the prompt", () => {
    expect(stripCommandEcho("Router#show clock\r\n12:00\r\nRouter#", "show clock")).toBe("12:00");
  });

  it("removes only the first echo, keeping identical output lines", () => {
    expect(stripCommandEcho("end\r\nend\r\nRouter#", "end")).toBe("end");
  });

  it("keeps output lines that merely end with '#'", () => {
    expect(stripCommandEcho("show x\r\ndescription Room #\r\nRouter#", "show x")).toBe(
      "description Room #",
    );
  });

  it("detects prompts with escape codes and rejects non-prompt lines", () => {
    expect(matchTrailingPrompt("output\r\n\x1b[1mRouter#\x1b[0m ")).toBe("Router#");
    expect(matchTrailingPrompt("output\r\nRouter#\r\n")).toBeNull();
    expect(isPromptLine("island-1(vlan10)#")).toBe(true);
    expect(isPromptLine("description Room #")).toBe(false);
    expect(isSubContextPrompt("island-1(vlan10)#")).toBe(true);
    expect(isSubContextPrompt("  island-1(config-if)> ")).toBe(true);
    expect(isSubContextPrompt("Router#")).toBe(false);
    expect(isSubContextPrompt("Router()x#")).toBe(false);
    expect(isSubContextPrompt("Router)#")).toBe(false);
    expect(isSubContextPrompt("(a)b)#")).toBe(false);
    expect(isSubContextPrompt("#")).toBe(false);
  });
});

describe("iterative helpers", () => {
  it("runCommands runs commands in order and keys results by command", async () => {
    const { session, channel } = createSession((w) => [`${w}out:${w.trim()}\r\nRouter#`]);
    const results = await runCommands(session, [
      { cmd: "show a", waitMs: 1_000 },
      { cmd: "show b", waitMs: 1_000 },
      { cmd: "show c", waitMs: 1_000 },
    ]);
    expect(Object.keys(results)).toEqual(["show a", "show b", "show c"]);
    expect(results["show b"]).toBe("out:show b");
    expect(channel.write.mock.calls.map((c) => c[0])).toEqual(["show a\n", "show b\n", "show c\n"]);
  });

  it("probeSession sends an empty line and returns the prompt", async () => {
    const { session, channel } = createSession(() => ["\r\nRouter(vlan10)#"]);
    expect(await probeSession(session, 1_000)).toBe("Router(vlan10)#");
    expect(channel.write).toHaveBeenCalledWith("\n");
  });

  it("probeSession fails when no prompt comes back", async () => {
    const { session } = createSession(() => []);
    await expect(probeSession(session, 80)).rejects.toBeInstanceOf(SshCommandTimeoutError);
  });
});
