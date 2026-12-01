#!/usr/bin/env node
/**
 * verify-repo-invariants.mjs — Zero-dependency CI check enforcing
 * Island Router repository invariants from AGENTS.md and CODING-STANDARDS.md.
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

function stripComments(source) {
  let out = "";
  let i = 0;

  while (i < source.length) {
    if (source.startsWith("/*", i)) {
      const end = source.indexOf("*/", i + 2);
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

check("Island CLI rule (no 'configure terminal' in src/core/configure.ts)", () => {
  const configurePath = path.join(ROOT, "src/core/configure.ts");
  const source = fs.readFileSync(configurePath, "utf8");
  const codeOnly = stripComments(source);
  assert(
    !/configure\s+terminal/i.test(codeOnly),
    "Found forbidden 'configure terminal' in executable code inside src/core/configure.ts.",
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

check("Secret & build hygiene (devices.json, .env, build/ untracked in git)", () => {
  if (!fs.existsSync(path.join(ROOT, ".git"))) {
    return;
  }
  const gitBin = ["/usr/bin/git", "/usr/local/bin/git", "/bin/git"].find((candidate) =>
    fs.existsSync(candidate),
  );
  assert(gitBin, "Could not locate git in standard system directories.");
  const tracked = execFileSync(gitBin, ["ls-files", "--", "devices.json", ".env", "build"], {
    cwd: ROOT,
    encoding: "utf8",
  }).trim();
  assert(
    tracked === "",
    `Forbidden files are tracked by git:\n${tracked}`,
  );
});

if (failures.length > 0) {
  console.error(`\n${failures.length} repository invariant check(s) failed.`);
  process.exit(1);
}

console.log("\nAll repository invariants passed.");
