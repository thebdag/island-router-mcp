#!/usr/bin/env node
/**
 * write-coverage-summary.mjs — Formats coverage/coverage-summary.json into
 * a Markdown table for GITHUB_STEP_SUMMARY (or stdout when run locally).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const summaryPath = path.join(ROOT, "coverage", "coverage-summary.json");

if (!fs.existsSync(summaryPath)) {
  console.error(`Coverage summary not found at ${summaryPath}. Run 'npm run test:coverage' first.`);
  process.exit(1);
}

const summary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
const total = summary.total;

const rows = [
  ["Statements", total.statements],
  ["Branches", total.branches],
  ["Functions", total.functions],
  ["Lines", total.lines],
];

const lines = [
  "## Vitest Coverage Summary",
  "",
  "| Metric | Covered | Total | Coverage |",
  "| --- | ---: | ---: | ---: |",
];

for (const [label, metric] of rows) {
  lines.push(
    `| ${label} | ${metric.covered} | ${metric.total} | ${Number(metric.pct).toFixed(2)}% |`,
  );
}
lines.push("");

const markdown = lines.join("\n");
const stepSummaryPath = process.env["GITHUB_STEP_SUMMARY"];

if (stepSummaryPath) {
  fs.appendFileSync(stepSummaryPath, `${markdown}\n`, "utf8");
  console.log("Wrote Vitest coverage summary to GITHUB_STEP_SUMMARY.");
} else {
  console.log(markdown);
}
