#!/usr/bin/env node
/**
 * extract-changelog.mjs — Extracts the CHANGELOG.md section for a given SemVer
 * version (e.g. `0.6.0`). Prints the matching section to stdout, or exits with
 * code 0 and empty output when no matching section exists.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const targetVersion = (process.argv[2] ?? "").replace(/^v/, "").trim();

if (!targetVersion) {
  console.error("Usage: node scripts/extract-changelog.mjs <version>");
  process.exit(1);
}

const changelogPath = path.join(ROOT, "CHANGELOG.md");
if (!fs.existsSync(changelogPath)) {
  process.exit(0);
}

const lines = fs.readFileSync(changelogPath, "utf8").split(/\r?\n/);
const headerPrefix = `## [${targetVersion}]`;
const captured = [];
let inSection = false;

for (const line of lines) {
  if (line.startsWith("## [")) {
    if (inSection) {
      break;
    }
    if (line.startsWith(headerPrefix)) {
      inSection = true;
      continue;
    }
  } else if (inSection) {
    captured.push(line);
  }
}

const body = captured.join("\n").replace(/^---\s*$/gm, "").trim();
if (body.length > 0) {
  console.log(body);
}
