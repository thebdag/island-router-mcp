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
  return out.sort((a, b) => a.localeCompare(b));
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
  // Each `from "x"` belongs to the nearest import/export keyword before it.
  for (const m of code.matchAll(/\bfrom\s*["']([^"'\n]+)["']/g)) {
    const start = Math.max(code.lastIndexOf("import", m.index), code.lastIndexOf("export", m.index));
    if (start === -1) {
      continue;
    }
    const typeOnly = /^(?:import|export)\s+type\b/.test(code.slice(start, m.index));
    found.push({ specifier: m[1], typeOnly, line: lineAt(code, m.index) });
  }
  for (const m of code.matchAll(/^[ \t]*import[ \t]*["']([^"'\n]+)["']/gm)) {
    found.push({ specifier: m[1], typeOnly: false, line: lineAt(code, m.index) });
  }
  for (const m of code.matchAll(/\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/g)) {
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

check("Agent instruction pointers (each CLAUDE.md is exactly '@AGENTS.md', beside an AGENTS.md)", () => {
  // Claude Code loads CLAUDE.md, other agents load AGENTS.md. One source of truth:
  // CLAUDE.md only imports its sibling. (A line like "@see AGENTS.md" imports nothing.)
  const skip = new Set([".git", "node_modules", "build", "coverage", ".agent-notes"]);
  const dirsWith = { "AGENTS.md": new Set(), "CLAUDE.md": new Set() };
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(ROOT, rel || "."), { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory() && !skip.has(entry.name)) {
        walk(child);
      } else if (entry.isFile() && entry.name in dirsWith) {
        dirsWith[entry.name].add(rel || ".");
      }
    }
  };
  walk("");
  const hits = [];
  for (const dir of [...dirsWith["CLAUDE.md"]].sort((a, b) => a.localeCompare(b))) {
    const rel = dir === "." ? "CLAUDE.md" : `${dir}/CLAUDE.md`;
    if (readSource(rel).trim() !== "@AGENTS.md") {
      hits.push(`${rel}: must contain only '@AGENTS.md' (put the rules in AGENTS.md)`);
    }
    if (!dirsWith["AGENTS.md"].has(dir)) {
      hits.push(`${rel}: no AGENTS.md beside it to import`);
    }
  }
  for (const dir of [...dirsWith["AGENTS.md"]].sort((a, b) => a.localeCompare(b))) {
    if (!dirsWith["CLAUDE.md"].has(dir)) {
      const rel = dir === "." ? "CLAUDE.md" : `${dir}/CLAUDE.md`;
      hits.push(`${rel}: missing; create it containing '@AGENTS.md' so Claude Code loads these rules`);
    }
  }
  assertNoHits(hits, "CLAUDE.md files must be one-line pointers to their AGENTS.md:");
});

check("Env vars documented (every ISLAND_*/ROUTER_* name in src/ appears in README.md)", () => {
  // Names that look like env vars but are not settings a person can set.
  const NOT_SETTINGS = new Map([
    ["ROUTER_BUSY", "AxiError code (src/cli/session.ts)"],
    ["ROUTER_REJECTED", "AxiError code (src/cli/session.ts)"],
    ["ISLAND_GRAFANA_PASSWORD_PENDING", "internal marker the installer writes to .env"],
  ]);
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  const names = new Map();
  for (const rel of listTsFiles("src")) {
    const code = stripComments(readSource(rel));
    const re = /["'`]((?:ISLAND|ROUTER)_[A-Z0-9_]+)["'`]|\benv\.((?:ISLAND|ROUTER)_[A-Z0-9_]+)\b/g;
    for (const m of code.matchAll(re)) {
      const name = m[1] ?? m[2];
      if (!names.has(name)) {
        names.set(name, `${rel}:${lineAt(code, m.index)}`);
      }
    }
  }
  const hits = [];
  for (const [name, where] of [...names].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (!NOT_SETTINGS.has(name) && !readme.includes(`\`${name}\``)) {
      hits.push(`${name}  (first used at ${where})`);
    }
  }
  assertNoHits(
    hits,
    "Document these in the README env-var table (or, if one is not a setting, add it to NOT_SETTINGS in this script with the reason):",
  );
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
