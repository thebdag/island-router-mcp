#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook (Edit|Write|MultiEdit|NotebookEdit).
 *
 * Enforces the Learning Loop in AGENTS.md: standing rule files (every AGENTS.md
 * and CLAUDE.md, and docs/standards/) change only with a human's approval.
 * For those paths it answers "ask", so Claude Code shows the person an approval
 * prompt with the reason below. Every other path passes through untouched.
 */

import path from "node:path";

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

export function isStandingRuleFile(relPath) {
  const rel = relPath.split(path.sep).join("/");
  const base = rel.split("/").pop();
  return base === "AGENTS.md" || base === "CLAUDE.md" || rel.startsWith("docs/standards/");
}

async function main() {
  let input;
  try {
    input = JSON.parse(await readStdin());
  } catch {
    // Malformed hook input is a harness problem, not an edit to gate.
    process.stderr.write("guard-rule-files: could not parse hook input; allowing the tool call.\n");
    return;
  }

  const toolInput = input?.tool_input ?? {};
  const target = toolInput.file_path ?? toolInput.notebook_path;
  if (typeof target !== "string" || target === "") {
    return;
  }

  const projectDir = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
  const rel = path.relative(projectDir, path.resolve(input.cwd || projectDir, target));
  if (rel.startsWith("..") || path.isAbsolute(rel) || !isStandingRuleFile(rel)) {
    return;
  }

  const reason =
    `${rel.split(path.sep).join("/")} is a standing rule file. AGENTS.md → Learning Loop: ` +
    "agents log candidate learnings in the PR description or .agent-notes/ and propose at most 3 promotions; " +
    "a human approves each one. Approve only if this edit applies a promotion you agreed to.";

  process.stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
        permissionDecisionReason: reason,
      },
    })}\n`,
  );
}

await main();
