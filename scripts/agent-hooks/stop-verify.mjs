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
 *   already passed (fingerprint cached in the git dir).
 * - If the agent was already sent back once (stop_hook_active) and the checks
 *   still fail, it lets the agent stop and tells the person instead, so a
 *   problem the agent cannot fix never loops forever.
 */

import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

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

function makeGit(root) {
  return (args, options = {}) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: options.encoding ?? "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    });
}

/** Paths in SCOPE that differ from origin/main or have uncommitted changes. */
function changedPaths(git) {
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
function fingerprint(git, root) {
  const hash = createHash("sha256");
  hash.update(git(["rev-parse", "HEAD"]));
  hash.update(git(["diff", "HEAD", "--binary", "--", ...SCOPE], { encoding: "buffer" }));
  const untracked = git(["ls-files", "--others", "--exclude-standard", "--", ...SCOPE])
    .split("\n")
    .filter(Boolean)
    .sort();
  for (const file of untracked) {
    hash.update(file);
    try {
      hash.update(fs.readFileSync(path.join(root, file)));
    } catch {
      hash.update("<unreadable>");
    }
  }
  return hash.digest("hex");
}

function tail(text, lines) {
  const all = text.trimEnd().split("\n");
  return all.slice(-lines).join("\n");
}

function runStep(root, step) {
  const result = spawnSync("npm", ["run", "-s", step], {
    cwd: root,
    encoding: "utf8",
    shell: process.platform === "win32",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  return { ok: result.status === 0, output: result.error ? String(result.error) : output };
}

function fail(stopHookActive, summary, detail) {
  if (stopHookActive) {
    // Already sent back once: stop looping, but make sure the person sees it.
    process.stdout.write(
      `${JSON.stringify({ systemMessage: `Stop hook: ${summary} The agent was sent back once and it still fails.` })}\n`,
    );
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
  const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
  const git = makeGit(root);

  let changed;
  let cacheFile;
  let print;
  try {
    changed = changedPaths(git);
    if (changed.length === 0) {
      return;
    }
    cacheFile = path.resolve(root, git(["rev-parse", "--git-path", "island-stop-verify"]).trim());
    print = fingerprint(git, root);
  } catch {
    process.stderr.write("stop-verify: not a git checkout or git is unavailable; skipping checks.\n");
    return;
  }

  if (fs.existsSync(cacheFile) && fs.readFileSync(cacheFile, "utf8").trim() === print) {
    return;
  }

  if (!fs.existsSync(path.join(root, "node_modules"))) {
    fail(stopHookActive, "dependencies are not installed, so the checks cannot run.", "Run `npm ci` first.");
  }

  for (const step of STEPS) {
    const { ok, output } = runStep(root, step);
    if (!ok) {
      fail(
        stopHookActive,
        `\`npm run ${step}\` failed (code changed in ${changed.length} file(s)).`,
        tail(output, TAIL_LINES),
      );
    }
  }

  fs.writeFileSync(cacheFile, `${print}\n`);
}

await main();
