#!/usr/bin/env node
/**
 * smoke-pack.mjs — End-to-end npm tarball verification.
 *
 * Packs the package with `npm pack`, installs the tarball into an isolated
 * temporary directory with `--omit=peer` (so optional `@google/adk` is absent),
 * and verifies the published binaries:
 *   1. island-router-mcp (--version, --help)
 *   2. island-axi (--version, --help)
 *   3. island-agent (explains how to install the missing optional @google/adk)
 *   4. island-mcp-server (MCP JSON-RPC initialize handshake over stdio)
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NPM_BIN = process.platform === "win32" ? "npm.cmd" : "npm";

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function runCommand(bin, args, cwd) {
  return execFileSync(bin, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function resolveInstalledBin(installDir, binName) {
  const pkgPath = path.join(installDir, "node_modules", "island-router-mcp", "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const relBin = pkg.bin?.[binName];
  assert(typeof relBin === "string", `Installed package.json missing bin '${binName}'.`);
  const absBin = path.resolve(path.dirname(pkgPath), relBin);
  assert(fs.existsSync(absBin), `Installed bin '${binName}' not found at ${absBin}.`);
  return absBin;
}

function probeMcpInitialize(binPath, expectedVersion) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [binPath], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdoutBuffer = "";
    let stderrBuffer = "";
    let settled = false;

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGTERM");
      if (err) {
        reject(err);
      } else {
        resolve(result);
      }
    };

    const timer = setTimeout(() => {
      finish(
        new Error(
          `Timed out waiting for MCP initialize response. stderr: ${stderrBuffer}`,
        ),
      );
    }, 10_000);

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderrBuffer += chunk;
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdoutBuffer += chunk;
      const newlineIdx = stdoutBuffer.indexOf("\n");
      if (newlineIdx === -1) return;
      const firstLine = stdoutBuffer.slice(0, newlineIdx).trim();
      try {
        const msg = JSON.parse(firstLine);
        assert(msg.id === 1, `Expected JSON-RPC id 1, got ${String(msg.id)}`);
        assert(
          msg.result?.serverInfo?.name === "island-router-mcp",
          `Unexpected MCP server name: ${String(msg.result?.serverInfo?.name)}`,
        );
        assert(
          msg.result?.serverInfo?.version === expectedVersion,
          `Expected MCP server version ${expectedVersion}, got ${String(msg.result?.serverInfo?.version)}`,
        );
        finish(null, msg);
      } catch (parseErr) {
        finish(parseErr);
      }
    });

    child.on("error", (err) => finish(err));
    child.on("exit", (code) => {
      if (!settled) {
        finish(
          new Error(
            `island-mcp-server exited prematurely with code ${String(code)}. stderr: ${stderrBuffer}`,
          ),
        );
      }
    });

    const initializeRequest = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "pack-smoke-test", version: "1.0.0" },
      },
    };

    child.stdin.write(`${JSON.stringify(initializeRequest)}\n`);
  });
}

async function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const expectedVersion = pkg.version;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "island-pack-smoke-"));

  try {
    console.log(`Packing ${pkg.name}@${expectedVersion} into ${tmpDir}...`);
    const packRaw = runCommand(
      NPM_BIN,
      ["pack", "--json", "--pack-destination", tmpDir],
      ROOT,
    );
    const packJsonStart = packRaw.indexOf("[");
    assert(packJsonStart !== -1, `Could not parse npm pack JSON output:\n${packRaw}`);
    const packInfo = JSON.parse(packRaw.slice(packJsonStart))[0];
    assert(packInfo?.filename, "npm pack did not report a tarball filename.");

    const filePaths = new Set((packInfo.files ?? []).map((f) => f.path));
    for (const requiredFile of [
      "build/server.js",
      "build/cli/install.js",
      "build/cli/island-axi.js",
      "skills/island-axi/SKILL.md",
      "LICENSE",
      "README.md",
      "devices.example.json",
    ]) {
      assert(
        filePaths.has(requiredFile),
        `Tarball is missing required file '${requiredFile}'.`,
      );
    }
    for (const forbiddenFile of ["devices.json", ".env"]) {
      assert(
        !filePaths.has(forbiddenFile),
        `Tarball must NOT include secret file '${forbiddenFile}'.`,
      );
    }
    console.log(`PASS  Tarball contents verified (${packInfo.files.length} files).`);

    const tarballPath = path.join(tmpDir, packInfo.filename);
    const installDir = path.join(tmpDir, "install-check");
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(
      path.join(installDir, "package.json"),
      JSON.stringify({ name: "smoke-consumer", private: true }, null, 2),
      "utf8",
    );

    console.log("Installing tarball in isolated directory with --omit=peer...");
    runCommand(
      NPM_BIN,
      ["install", "--no-audit", "--no-fund", "--omit=peer", "--ignore-scripts", tarballPath],
      installDir,
    );

    assert(
      !fs.existsSync(path.join(installDir, "node_modules", "@google", "adk")),
      "Expected optional peer @google/adk to be omitted during clean consumer install.",
    );
    console.log("PASS  Clean install succeeded without optional peer @google/adk.");

    const installerBin = resolveInstalledBin(installDir, "island-router-mcp");
    const installerVer = runCommand(process.execPath, [installerBin, "--version"], installDir).trim();
    assert(
      installerVer === expectedVersion,
      `island-router-mcp --version returned '${installerVer}', expected '${expectedVersion}'.`,
    );
    const installerHelp = runCommand(process.execPath, [installerBin, "--help"], installDir);
    assert(
      installerHelp.includes("One-Step Guided Installer"),
      "island-router-mcp --help output missing expected header.",
    );
    console.log("PASS  island-router-mcp (--version, --help)");

    const axiBin = resolveInstalledBin(installDir, "island-axi");
    const axiVer = runCommand(process.execPath, [axiBin, "--version"], installDir).trim();
    assert(
      axiVer === expectedVersion,
      `island-axi --version returned '${axiVer}', expected '${expectedVersion}'.`,
    );
    const axiHelp = runCommand(process.execPath, [axiBin, "--help"], installDir);
    assert(
      axiHelp.includes("island-axi"),
      "island-axi --help output missing expected usage text.",
    );
    console.log("PASS  island-axi (--version, --help)");

    // Without the optional peer @google/adk, island-agent explains how to install it.
    const agentBin = resolveInstalledBin(installDir, "island-agent");
    const agentRun = spawnSync(process.execPath, [agentBin, "fleet-audit", "--demo-healthy"], {
      cwd: installDir,
      encoding: "utf8",
    });
    assert(
      agentRun.status === 3 && agentRun.stderr.includes("npm install -g island-router-mcp @google/adk"),
      `island-agent without @google/adk should exit 3 with install help; got ${String(agentRun.status)}: ${agentRun.stderr}`,
    );
    console.log("PASS  island-agent (explains the missing optional @google/adk)");

    const mcpBin = resolveInstalledBin(installDir, "island-mcp-server");
    await probeMcpInitialize(mcpBin, expectedVersion);
    console.log("PASS  island-mcp-server (MCP JSON-RPC initialize)");

    console.log("\nTarball smoke test passed.");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

await main();
