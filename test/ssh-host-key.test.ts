import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Client, ClientChannel } from "ssh2";
import {
  computeHostKeyFingerprint,
  createHostVerifier,
  runCommand,
  verifyHostKey,
  type HostKeyVerificationResult,
  type ShellSession,
} from "../src/islandSsh.js";

/** Build a synthetic RFC 4253 ssh-ed25519 host public key wire blob. */
function makeFakeEd25519Key(seedByte: number): Buffer {
  const keyType = Buffer.from("ssh-ed25519", "ascii");
  const keyTypeLen = Buffer.alloc(4);
  keyTypeLen.writeUInt32BE(keyType.length, 0);

  const pubBytes = Buffer.alloc(32, seedByte);
  const pubLen = Buffer.alloc(4);
  pubLen.writeUInt32BE(pubBytes.length, 0);

  return Buffer.concat([keyTypeLen, keyType, pubLen, pubBytes]);
}

/** Generate an OpenSSH `|1|<salt>|<hmac-sha1>` hashed hostname entry. */
function hashKnownHost(hostSpec: string, saltBytes = Buffer.from("0123456789abcdef0123")): string {
  const hmac = crypto.createHmac("sha1", saltBytes).update(hostSpec).digest();
  return `|1|${saltBytes.toString("base64")}|${hmac.toString("base64")}`;
}

describe("SSH host key verification", () => {
  const routerKey = makeFakeEd25519Key(0x42);
  const otherKey = makeFakeEd25519Key(0x99);
  const routerKeyB64 = routerKey.toString("base64");
  const otherKeyB64 = otherKey.toString("base64");

  let tmpDir: string;
  let knownHostsFile: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "island-ssh-test-"));
    knownHostsFile = path.join(tmpDir, "known_hosts");
    savedEnv["ROUTER_KNOWN_HOSTS"] = process.env["ROUTER_KNOWN_HOSTS"];
    savedEnv["ISLAND_SSH_INSECURE_HOST_KEY"] = process.env["ISLAND_SSH_INSECURE_HOST_KEY"];
    delete process.env["ROUTER_KNOWN_HOSTS"];
    delete process.env["ISLAND_SSH_INSECURE_HOST_KEY"];
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  });

  describe("known_hosts matching", () => {
    it("accepts a plain host match on port 22", () => {
      fs.writeFileSync(knownHostsFile, `192.168.2.1 ssh-ed25519 ${routerKeyB64}\n`);

      const result = verifyHostKey(
        { host: "192.168.2.1", port: 22 },
        routerKey,
        { knownHostsPaths: [knownHostsFile] },
      );
      expect(result.verified).toBe(true);
      expect(result.method).toBe("known_hosts");
      expect(result.fingerprint).toBe(computeHostKeyFingerprint(routerKey).formatted);
    });

    it("accepts a [host]:port match for non-22 ports and rejects plain host entries", () => {
      fs.writeFileSync(
        knownHostsFile,
        [
          `192.168.2.1 ssh-ed25519 ${routerKeyB64}`,
          `[192.168.2.1]:2222 ssh-ed25519 ${routerKeyB64}`,
        ].join("\n") + "\n",
      );

      const ok = verifyHostKey(
        { host: "192.168.2.1", port: 2222 },
        routerKey,
        { knownHostsPaths: [knownHostsFile] },
      );
      expect(ok.verified).toBe(true);
      expect(ok.method).toBe("known_hosts");

      const wrongPort = verifyHostKey(
        { host: "192.168.2.1", port: 2200 },
        routerKey,
        { knownHostsPaths: [knownHostsFile] },
      );
      expect(wrongPort.verified).toBe(false);
      expect(wrongPort.reason).toContain("ssh-keyscan -p 2200 192.168.2.1");
    });

    it("accepts comma-separated hostnames and honors negated patterns", () => {
      fs.writeFileSync(
        knownHostsFile,
        [
          `router.local,192.168.2.1 ssh-ed25519 ${routerKeyB64}`,
          `*.lab.local,!blocked.lab.local ssh-ed25519 ${routerKeyB64}`,
        ].join("\n") + "\n",
      );

      expect(
        verifyHostKey(
          { host: "192.168.2.1", port: 22 },
          routerKey,
          { knownHostsPaths: [knownHostsFile] },
        ).verified,
      ).toBe(true);

      expect(
        verifyHostKey(
          { host: "router.local", port: 22 },
          routerKey,
          { knownHostsPaths: [knownHostsFile] },
        ).verified,
      ).toBe(true);

      expect(
        verifyHostKey(
          { host: "good.lab.local", port: 22 },
          routerKey,
          { knownHostsPaths: [knownHostsFile] },
        ).verified,
      ).toBe(true);

      expect(
        verifyHostKey(
          { host: "blocked.lab.local", port: 22 },
          routerKey,
          { knownHostsPaths: [knownHostsFile] },
        ).verified,
      ).toBe(false);
    });

    it("accepts OpenSSH HMAC-SHA1 hashed hostnames (|1|<salt>|<hash>)", () => {
      const hashedPort22 = hashKnownHost("192.168.2.1");
      const hashedPort2222 = hashKnownHost("[192.168.2.50]:2222");
      fs.writeFileSync(
        knownHostsFile,
        [
          `${hashedPort22} ssh-ed25519 ${routerKeyB64}`,
          `${hashedPort2222} ssh-ed25519 ${routerKeyB64}`,
        ].join("\n") + "\n",
      );

      const res22 = verifyHostKey(
        { host: "192.168.2.1", port: 22 },
        routerKey,
        { knownHostsPaths: [knownHostsFile] },
      );
      expect(res22.verified).toBe(true);
      expect(res22.method).toBe("known_hosts");

      const res2222 = verifyHostKey(
        { host: "192.168.2.50", port: 2222 },
        routerKey,
        { knownHostsPaths: [knownHostsFile] },
      );
      expect(res2222.verified).toBe(true);
      expect(res2222.method).toBe("known_hosts");

      const resOther = verifyHostKey(
        { host: "192.168.2.99", port: 22 },
        routerKey,
        { knownHostsPaths: [knownHostsFile] },
      );
      expect(resOther.verified).toBe(false);
    });

    it("rejects mismatched keys for a known host with remediation guidance", () => {
      fs.writeFileSync(knownHostsFile, `192.168.2.1 ssh-ed25519 ${otherKeyB64}\n`);

      const result = verifyHostKey(
        { host: "192.168.2.1", port: 22 },
        routerKey,
        { knownHostsPaths: [knownHostsFile] },
      );
      expect(result.verified).toBe(false);
      expect(result.reason).toContain("mismatch");
      expect(result.reason).toContain("ssh-keygen -R 192.168.2.1");
      expect(result.reason).toContain("ssh-keyscan -p 22 192.168.2.1");
    });

    it("rejects unknown hosts when no matching known_hosts entry exists", () => {
      fs.writeFileSync(knownHostsFile, `# empty known_hosts\n`);

      const result = verifyHostKey(
        { host: "192.168.2.1", port: 22 },
        routerKey,
        { knownHostsPaths: [knownHostsFile] },
      );
      expect(result.verified).toBe(false);
      expect(result.reason).toContain("not found in known_hosts");
      expect(result.reason).toContain("ROUTER_KNOWN_HOSTS");
      expect(result.reason).toContain("hostKeyFingerprint");
      expect(result.reason).toContain("ISLAND_SSH_INSECURE_HOST_KEY=true");
    });

    it("rejects @revoked keys even if also present as a normal entry", () => {
      fs.writeFileSync(
        knownHostsFile,
        [
          `192.168.2.1 ssh-ed25519 ${routerKeyB64}`,
          `@revoked 192.168.2.1 ssh-ed25519 ${routerKeyB64}`,
        ].join("\n") + "\n",
      );

      const result = verifyHostKey(
        { host: "192.168.2.1", port: 22 },
        routerKey,
        { knownHostsPaths: [knownHostsFile] },
      );
      expect(result.verified).toBe(false);
      expect(result.reason).toContain("@revoked");
    });

    it("reads ROUTER_KNOWN_HOSTS env var when knownHostsPaths is not overridden", () => {
      fs.writeFileSync(knownHostsFile, `10.99.88.77 ssh-ed25519 ${routerKeyB64}\n`);
      process.env["ROUTER_KNOWN_HOSTS"] = knownHostsFile;

      const result = verifyHostKey({ host: "10.99.88.77", port: 22 }, routerKey);
      expect(result.verified).toBe(true);
      expect(result.method).toBe("known_hosts");
    });
  });

  describe("device.hostKeyFingerprint pinning", () => {
    it("matches SHA256:<base64> fingerprint (with or without padding)", () => {
      const fp = computeHostKeyFingerprint(routerKey);

      const resNoPad = verifyHostKey(
        { host: "192.168.2.1", port: 22, hostKeyFingerprint: fp.formatted },
        routerKey,
        { knownHostsPaths: [] },
      );
      expect(resNoPad.verified).toBe(true);
      expect(resNoPad.method).toBe("fingerprint");

      const resWithPad = verifyHostKey(
        { host: "192.168.2.1", port: 22, hostKeyFingerprint: `${fp.formatted}=` },
        routerKey,
        { knownHostsPaths: [] },
      );
      expect(resWithPad.verified).toBe(true);
      expect(resWithPad.method).toBe("fingerprint");
    });

    it("matches 64-char SHA-256 hex fingerprint (raw or colon-separated)", () => {
      const fp = computeHostKeyFingerprint(routerKey);

      const resHex = verifyHostKey(
        { host: "192.168.2.1", port: 22, hostKeyFingerprint: fp.sha256Hex },
        routerKey,
        { knownHostsPaths: [] },
      );
      expect(resHex.verified).toBe(true);
      expect(resHex.method).toBe("fingerprint");

      const colonHex = fp.sha256Hex.match(/.{2}/g)!.join(":");
      const resColonHex = verifyHostKey(
        { host: "192.168.2.1", port: 22, hostKeyFingerprint: colonHex },
        routerKey,
        { knownHostsPaths: [] },
      );
      expect(resColonHex.verified).toBe(true);
      expect(resColonHex.method).toBe("fingerprint");
    });

    it("rejects mismatched pinned fingerprint even if known_hosts contains the key", () => {
      fs.writeFileSync(knownHostsFile, `192.168.2.1 ssh-ed25519 ${routerKeyB64}\n`);
      const wrongFp = computeHostKeyFingerprint(otherKey).formatted;

      const result = verifyHostKey(
        { host: "192.168.2.1", port: 22, hostKeyFingerprint: wrongFp },
        routerKey,
        { knownHostsPaths: [knownHostsFile] },
      );
      expect(result.verified).toBe(false);
      expect(result.reason).toContain("fingerprint mismatch");
    });
  });

  describe("ISLAND_SSH_INSECURE_HOST_KEY opt-in", () => {
    it("is strict by default and allows unverified host keys only when opted in", () => {
      const strict = verifyHostKey(
        { host: "192.168.2.1", port: 22 },
        routerKey,
        { knownHostsPaths: [] },
      );
      expect(strict.verified).toBe(false);

      process.env["ISLAND_SSH_INSECURE_HOST_KEY"] = "false";
      const stillStrict = verifyHostKey(
        { host: "192.168.2.1", port: 22 },
        routerKey,
        { knownHostsPaths: [] },
      );
      expect(stillStrict.verified).toBe(false);

      process.env["ISLAND_SSH_INSECURE_HOST_KEY"] = "true";
      const optedIn = verifyHostKey(
        { host: "192.168.2.1", port: 22 },
        routerKey,
        { knownHostsPaths: [] },
      );
      expect(optedIn.verified).toBe(true);
      expect(optedIn.method).toBe("insecure_opt_in");

      process.env["ISLAND_SSH_INSECURE_HOST_KEY"] = "1";
      const optedInOne = verifyHostKey(
        { host: "192.168.2.1", port: 22 },
        routerKey,
        { knownHostsPaths: [] },
      );
      expect(optedInOne.verified).toBe(true);
      expect(optedInOne.method).toBe("insecure_opt_in");
    });

    it("createHostVerifier returns boolean and forwards verification details to onResult", () => {
      let captured: HostKeyVerificationResult | undefined;
      const verifier = createHostVerifier(
        { host: "192.168.2.1", port: 22 },
        {
          knownHostsPaths: [],
          onResult: (res) => {
            captured = res;
          },
        },
      );

      expect(verifier(routerKey)).toBe(false);
      expect(captured?.verified).toBe(false);
      expect(captured?.reason).toContain("ssh-keyscan");
    });
  });
});

describe("runCommand defense-in-depth", () => {
  function createMockSession() {
    const channel = new EventEmitter() as EventEmitter & {
      write: ReturnType<typeof vi.fn>;
    };
    channel.write = vi.fn((data: string) => {
      queueMicrotask(() => {
        channel.emit("data", Buffer.from(`${data}Router#\n`));
      });
      return true;
    });

    const session: ShellSession = {
      conn: {} as Client,
      channel: channel as unknown as ClientChannel,
    };
    return { session, channel };
  }

  it("rejects commands containing newline, carriage return, NUL, or other control chars before writing", async () => {
    const payloads = [
      "show version\nreload",
      "show version\rreload",
      "show version\0",
      "show version\x1b[31m",
      "show\tversion",
    ];

    for (const badCmd of payloads) {
      const { session, channel } = createMockSession();
      await expect(runCommand(session, badCmd, 50)).rejects.toThrow(
        "Invalid CLI command: contains control characters or newlines",
      );
      expect(channel.write).not.toHaveBeenCalled();
    }
  });

  it("writes normal single-line commands to the channel", async () => {
    const { session, channel } = createMockSession();
    const out = await runCommand(session, "show version", 50);
    expect(channel.write).toHaveBeenCalledWith("show version\n");
    expect(out).toBe("");
  });
});
