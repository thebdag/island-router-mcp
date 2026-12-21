#!/usr/bin/env node
/**
 * Claude Code Stop hook: an agent may not finish with broken code.
 *
 * When code changed (working tree, or commits since origin/main), runs the
 * AGENTS.md verify steps in order: typecheck, build, verify:invariants, test.
 * On the first failure it exits 2 and prints the step and the end of its
 * output to stderr, which sends the agent back to fix it.
 *
 * - Skips when nothing under the code paths changed, or when this exact state
 *   already passed (fingerprint cached in node_modules/.cache/).
 * - If the agent was already sent back once (stop_hook_active) and the checks
 *   still fail, it lets the agent stop and tells the person instead, so a
 *   problem the agent cannot fix never loops forever.
 *
 * Paths and programs come only from this file's location and fixed
 * directories, never from hook input or PATH.
 */

import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CACHE_FILE = path.join(ROOT, "node_modules", ".cache", "island-stop-verify");
const STEPS = ["typecheck", "build", "verify:invariants", "test"];
const SCOPE = [
  "src",
  "test",
  "scripts",
  "skills",
  ".agent/skills",
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "tsconfig.typecheck.json",
  "vitest.config.ts",
  "vitest.live.config.ts",
];
const TAIL_LINES = 60;

const GIT_BIN = [
  "/usr/bin/git",
  "/usr/local/bin/git",
  "/opt/homebrew/bin/git",
  "/bin/git",
  "C:\\Program Files\\Git\\cmd\\git.exe",
].find((candidate) => fs.existsSync(candidate));

// npm ships next to the node binary that runs this hook (Unix: ../lib, Windows: same dir).
const NODE_DIR = path.dirname(process.execPath);
const NPM_CLI = [
  path.join(NODE_DIR, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  path.join(NODE_DIR, "node_modules", "npm", "bin", "npm-cli.js"),
].find((candidate) => fs.existsSync(candidate));

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
  });
}

function git(args, encoding = "utf8") {
  return execFileSync(GIT_BIN, args, {
    cwd: ROOT,
    encoding,
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** Paths in SCOPE that differ from origin/main or have uncommitted changes. */
function changedPaths() {
  const changed = new Set();
  for (const line of git(["status", "--porcelain", "--untracked-files=all", "--", ...SCOPE]).split("\n")) {
    if (line.trim() !== "") {
      changed.add(line.slice(3));
    }
  }
  try {
    const base = git(["merge-base", "HEAD", "origin/main"]).trim();
    for (const file of git(["diff", "--name-only", base, "HEAD", "--", ...SCOPE]).split("\n")) {
      if (file !== "") {
        changed.add(file);
      }
    }
  } catch {
    // No origin/main locally: judge by the working tree alone.
  }
  return [...changed];
}

/** Hash of HEAD, the uncommitted diff, and untracked file contents in SCOPE. */
function fingerprint() {
  const hash = createHash("sha256");
  hash.update(git(["rev-parse", "HEAD"]));
  hash.update(git(["diff", "HEAD", "--binary", "--", ...SCOPE], "buffer"));
  const untracked = git(["ls-files", "--others", "--exclude-standard", "--", ...SCOPE])
    .split("\n")
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
  for (const file of untracked) {
    hash.update(file);
    try {
      hash.update(fs.readFileSync(path.join(ROOT, file)));
    } catch {
      hash.update("<unreadable>");
    }
  }
  return hash.digest("hex");
}

function tail(text, lines) {
  return text.trimEnd().split("\n").slice(-lines).join("\n");
}

function runStep(step) {
  const result = spawnSync(process.execPath, [NPM_CLI, "run", "-s", step], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
  });
  if (result.error) {
    return { ok: false, output: String(result.error) };
  }
  return { ok: result.status === 0, output: (result.stdout ?? "") + (result.stderr ?? "") };
}

/** Last passing fingerprint, or "" (read without a separate exists check: no race). */
function readCache() {
  try {
    return fs.readFileSync(CACHE_FILE, "utf8").trim();
  } catch {
    return "";
  }
}

function notify(message) {
  process.stdout.write(`${JSON.stringify({ systemMessage: message })}\n`);
}

function fail(stopHookActive, summary, detail) {
  if (stopHookActive) {
    // Already sent back once: stop looping, but make sure the person sees it.
    notify(`Stop hook: ${summary} The agent was sent back once and it still fails.`);
    process.exit(0);
  }
  process.stderr.write(`Stop blocked: ${summary}\nFix it, then finish. Output:\n${detail}\n`);
  process.exit(2);
}

async function main() {
  let input = {};
  try {
    input = JSON.parse((await readStdin()) || "{}");
  } catch {
    // Run the checks anyway; only stop_hook_active comes from the input.
  }
  const stopHookActive = input.stop_hook_active === true;

  if (!GIT_BIN) {
    notify("Stop hook: git not found in standard locations; verification skipped.");
    return;
  }

  let changed;
  let print;
  try {
    changed = changedPaths();
    if (changed.length === 0) {
      return;
    }
    print = fingerprint();
  } catch {
    notify("Stop hook: not a git checkout; verification skipped.");
    return;
  }

  if (readCache() === print) {
    return;
  }

  if (!fs.existsSync(path.join(ROOT, "node_modules"))) {
    fail(stopHookActive, "dependencies are not installed, so the checks cannot run.", "Run `npm ci` first.");
  }
  if (!NPM_CLI) {
    notify("Stop hook: npm not found next to node; verification skipped. Run the AGENTS.md Verify commands by hand.");
    return;
  }

  for (const step of STEPS) {
    const { ok, output } = runStep(step);
    if (!ok) {
      const summary = `\`npm run ${step}\` failed (code changed in ${changed.length} file(s)).`;
      fail(stopHookActive, summary, tail(output, TAIL_LINES));
    }
  }

  fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
  fs.writeFileSync(CACHE_FILE, `${print}\n`);
}

await main();
