#!/usr/bin/env node
/**
 * verify-repo-invariants.mjs — Zero-dependency CI check enforcing
 * Island Router repository invariants (rules with no exceptions).
 *
 * Judgment calls live in AGENTS.md files; anything that can be checked
 * mechanically belongs here instead, so it never drifts into prose.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];

function check(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${message}`);
    console.error(`FAIL  ${name}\n      ${message}`);
  }
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

/** Throws one error listing every hit, if there are any. */
function assertNoHits(hits, message) {
  assert(hits.length === 0, `${message}\n      ${hits.join("\n      ")}`);
}

function stripComments(source) {
  let out = "";
  let i = 0;

  while (i < source.length) {
    if (source.startsWith("/*", i)) {
      const end = source.indexOf("*/", i + 2);
      // Keep line breaks so line numbers still match the original file.
      const comment = source.slice(i, end === -1 ? source.length : end + 2);
      out += comment.replace(/[^\n]/g, "");
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (source.startsWith("//", i)) {
      const end = source.indexOf("\n", i + 2);
      i = end === -1 ? source.length : end;
      continue;
    }
    out += source[i];
    i += 1;
  }

  return out;
}

function readPackageJson() {
  const pkgPath = path.join(ROOT, "package.json");
  return JSON.parse(fs.readFileSync(pkgPath, "utf8"));
}

function readSource(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

/** Repo-relative paths (POSIX separators) of every `.ts` file under `dir`, sorted. */
function listTsFiles(dir) {
  const out = [];
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true })) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(child);
      } else if (entry.isFile() && entry.name.endsWith(".ts")) {
        out.push(child);
      }
    }
  };
  walk(dir);
  return out.sort();
}

/** 1-based line number of a character offset. */
function lineAt(source, index) {
  return source.slice(0, index).split("\n").length;
}

/** Every match of `re` in a file's code (comments removed), as `file:line  text`. */
function codeHits(rel, re) {
  const code = stripComments(readSource(rel));
  const hits = [];
  for (const m of code.matchAll(re)) {
    hits.push(`${rel}:${lineAt(code, m.index)}  ${m[0].trim()}`);
  }
  return hits;
}

/**
 * Module specifiers of a file's static imports, re-exports and dynamic imports,
 * with whether the statement is type-only (`import type` / `export type`).
 */
function importsOf(source) {
  const code = stripComments(source);
  const found = [];
  const staticRe = /(?:^|[\n;])\s*(?:import|export)\s+(type\s+)?[^;]*?\bfrom\s*["']([^"']+)["']/g;
  for (const m of code.matchAll(staticRe)) {
    found.push({ specifier: m[2], typeOnly: Boolean(m[1]), line: lineAt(code, m.index + m[0].length) });
  }
  const sideEffectRe = /(?:^|[\n;])\s*import\s*["']([^"']+)["']/g;
  for (const m of code.matchAll(sideEffectRe)) {
    found.push({ specifier: m[1], typeOnly: false, line: lineAt(code, m.index + m[0].length) });
  }
  const dynamicRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const m of code.matchAll(dynamicRe)) {
    found.push({ specifier: m[1], typeOnly: false, line: lineAt(code, m.index) });
  }
  return found;
}

check("Skill mirror parity (skills/island-axi vs .agent/skills/island-axi)", () => {
  const publicSkill = fs.readFileSync(
    path.join(ROOT, "skills/island-axi/SKILL.md"),
    "utf8",
  );
  const agentSkill = fs.readFileSync(
    path.join(ROOT, ".agent/skills/island-axi/SKILL.md"),
    "utf8",
  );
  assert(
    publicSkill === agentSkill,
    "skills/island-axi/SKILL.md and .agent/skills/island-axi/SKILL.md have drifted — keep them identical.",
  );
});

check("Codex/OpenCode skill root symlink (.agents/skills -> ../.agent/skills)", () => {
  const symlinkPath = path.join(ROOT, ".agents/skills");
  const stat = fs.lstatSync(symlinkPath);
  assert(stat.isSymbolicLink(), ".agents/skills must be a symbolic link.");
  const target = fs.readlinkSync(symlinkPath);
  assert(
    target === "../.agent/skills",
    `Expected .agents/skills -> ../.agent/skills, got ${target}`,
  );
  const readmePath = path.join(symlinkPath, "README.md");
  assert(
    fs.existsSync(readmePath),
    ".agents/skills symlink does not resolve to an existing skills directory.",
  );
});

check("Island CLI rule (no 'configure terminal' / 'conf t' anywhere in src/)", () => {
  // The Island Router is not Cisco IOS: config commands run at the global prompt.
  // A line that also says "never" is guidance for a person or model (agent
  // prompts, runbooks), not a command, and is allowed.
  const pattern = /\bconf(?:igure)?\s+t(?:erm(?:inal)?)?\b/i;
  const hits = [];
  for (const rel of listTsFiles("src")) {
    const lines = stripComments(readSource(rel)).split("\n");
    for (const [i, text] of lines.entries()) {
      if (pattern.test(text) && !/\bnever\b/i.test(text)) {
        hits.push(`${rel}:${i + 1}  ${text.trim()}`);
      }
    }
  }
  assertNoHits(
    hits,
    "Found 'configure terminal' in code. Island config commands run directly at the global prompt (docs/standards/island-cli.md):",
  );
});

check("No TypeScript escape hatches in src/ (@ts-ignore, @ts-nocheck, @ts-expect-error, any)", () => {
  const hits = [];
  for (const rel of listTsFiles("src")) {
    const raw = readSource(rel);
    for (const m of raw.matchAll(/@ts-(?:ignore|nocheck|expect-error)\b/g)) {
      hits.push(`${rel}:${lineAt(raw, m.index)}  ${m[0]}`);
    }
    hits.push(...codeHits(rel, /\bas\s+any\b|:\s*any\s*[;,)=\]|>]|[<,]\s*any\s*[,>]|\bany\[\]/g));
  }
  assertNoHits(hits, "Type the value (or use `unknown` and narrow it) instead of silencing the compiler:");
});

check("Parsers are pure (src/parsers/ imports no SSH, file, process, network or ../ code)", () => {
  const forbidden = new Set([
    "ssh2",
    "fs",
    "fs/promises",
    "child_process",
    "http",
    "https",
    "dgram",
    "worker_threads",
  ]);
  const hits = [];
  for (const rel of listTsFiles("src/parsers")) {
    for (const imp of importsOf(readSource(rel))) {
      const bare = imp.specifier.replace(/^node:/, "");
      const leavesParsers = imp.specifier.startsWith("../") && !imp.typeOnly;
      if (forbidden.has(bare) || leavesParsers) {
        hits.push(`${rel}:${imp.line}  ${imp.specifier}`);
      }
    }
  }
  assertNoHits(hits, "Parsers must be pure `(raw: string) => typed data` functions (src/parsers/AGENTS.md):");
});

check("Single show allowlist (ALLOWED_SHOW_COMMANDS declared only in src/allowedCommands.ts)", () => {
  const hits = [];
  for (const rel of listTsFiles("src")) {
    if (rel !== "src/allowedCommands.ts") {
      hits.push(...codeHits(rel, /\b(?:const|let|var)\s+ALLOWED_SHOW_COMMANDS\b/g));
    }
  }
  assertNoHits(hits, "Edit the allowlist in src/allowedCommands.ts only (re-export it elsewhere):");
});

check("Thin surfaces (MCP adapter, island-axi, ADK agents open no SSH themselves)", () => {
  // Type-only imports of islandSsh types are fine; runtime SSH goes through src/core/.
  const files = [
    "src/server.ts",
    "src/mcpServer.ts",
    ...listTsFiles("src/cli"),
    ...listTsFiles("src/agents"),
  ];
  const hits = [];
  for (const rel of files) {
    for (const imp of importsOf(readSource(rel))) {
      const isSsh = imp.specifier === "ssh2" || /(?:^|\/)islandSsh\.js$/.test(imp.specifier);
      if (isSsh && !imp.typeOnly) {
        hits.push(`${rel}:${imp.line}  ${imp.specifier}`);
      }
    }
  }
  assertNoHits(hits, "Surfaces must call src/core/ instead of SSH code (use `import type` for types):");
});

check("No console.log in src/ (stdout carries MCP JSON-RPC and TOON only)", () => {
  const hits = [];
  for (const rel of listTsFiles("src")) {
    hits.push(...codeHits(rel, /\bconsole\.log\s*\(/g));
  }
  assertNoHits(
    hits,
    "console.log writes to stdout, which corrupts MCP stdio and AXI output and can leak secrets. Use the AXI/TOON output helpers, or console.error for diagnostics:",
  );
});

check("Dependency ranges pinned to a major version (no *, latest, x, or open-ended >=)", () => {
  const pkg = readPackageJson();
  const hits = [];
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "overrides"]) {
    for (const [name, range] of Object.entries(pkg[field] ?? {})) {
      if (typeof range !== "string") {
        continue;
      }
      const r = range.trim();
      if (r === "" || /^(?:\*|x|X|latest|next)$/.test(r) || /^>=?[^<]*$/.test(r)) {
        hits.push(`${field}.${name}: "${range}"`);
      }
    }
  }
  assertNoHits(hits, 'Pin a major version, e.g. "^1.18.0":');
});

check("Built binaries exist and start with Node shebang", () => {
  const pkg = readPackageJson();
  assert(
    pkg.bin && typeof pkg.bin === "object" && Object.keys(pkg.bin).length > 0,
    "package.json must declare at least one bin entry.",
  );
  for (const [binName, relPath] of Object.entries(pkg.bin)) {
    const absPath = path.resolve(ROOT, relPath);
    assert(
      fs.existsSync(absPath),
      `Bin '${binName}' target '${relPath}' is missing (run 'npm run build' first).`,
    );
    const firstLine = fs.readFileSync(absPath, "utf8").split(/\r?\n/, 1)[0];
    assert(
      firstLine === "#!/usr/bin/env node",
      `Bin '${binName}' (${relPath}) must start with '#!/usr/bin/env node', got '${firstLine}'.`,
    );
  }
});

check("Package metadata hygiene (license, repository, SemVer, engines)", () => {
  const pkg = readPackageJson();
  assert(
    typeof pkg.version === "string" && /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(pkg.version),
    `Invalid SemVer version in package.json: ${String(pkg.version)}`,
  );
  assert(pkg.license === "MIT", "package.json must declare license 'MIT'.");
  assert(
    fs.existsSync(path.join(ROOT, "LICENSE")),
    "Root LICENSE file is missing.",
  );
  const repoUrl = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
  assert(
    typeof repoUrl === "string" && repoUrl.includes("github.com/thebdag/island-router-mcp"),
    "package.json repository.url is required for npm Trusted Publishing provenance.",
  );
  assert(
    typeof pkg.engines?.node === "string" && pkg.engines.node.includes("22"),
    "package.json engines.node must specify Node 22+.",
  );
});

check("Secret & build hygiene (secrets, build output, OS junk untracked; package-lock.json tracked)", () => {
  if (!fs.existsSync(path.join(ROOT, ".git"))) {
    return;
  }
  const gitBin = ["/usr/bin/git", "/usr/local/bin/git", "/bin/git"].find((candidate) =>
    fs.existsSync(candidate),
  );
  assert(gitBin, "Could not locate git in standard system directories.");
  const git = (args) => execFileSync(gitBin, args, { cwd: ROOT, encoding: "utf8" }).trim();
  const tracked = git([
    "ls-files",
    "--",
    "devices.json",
    ".env",
    ":(glob).env.*",
    "build",
    "node_modules",
    "coverage",
    ":(glob)**/.DS_Store",
  ]);
  assert(
    tracked === "",
    `Forbidden files are tracked by git (remove them with 'git rm --cached'):\n${tracked}`,
  );
  assert(
    git(["ls-files", "--", "package-lock.json"]) === "package-lock.json",
    "package-lock.json must be committed.",
  );
});

if (failures.length > 0) {
  console.error(`\n${failures.length} repository invariant check(s) failed.`);
  process.exit(1);
}

console.log("\nAll repository invariants passed.");
