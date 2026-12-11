/**
 * installer/steps/axiHooks.ts — Optional `island-axi` SessionStart hook wiring via
 * `axi-sdk-js` + companion skill installation guidance (REQ-015).
 */

import path from "node:path";
import { isTransientNpxPath } from "../axiCommand.js";
import { unwrapPrompt, type InstallerDeps } from "../prompts.js";

export interface AxiHooksStepResult {
  configured: boolean;
  detail: string;
}

export const COMPANION_SKILL_COMMAND =
  "npx skills add thebdag/island-router-mcp --skill island-axi";

const GLOBAL_INSTALL_HELP =
  "run `npm install -g island-router-mcp`, then `island-axi setup hooks`";

export async function runAxiHooksStep(deps: InstallerDeps): Promise<AxiHooksStepResult> {
  const { prompts, axiHooks } = deps;

  // npx runs island-axi from a temporary folder that is deleted later, so a hook pointing
  // at it would break. Hooks need a stable island-axi on PATH.
  if (isTransientNpxPath(deps.serverEntrypoint)) {
    prompts.info(
      "SessionStart hooks need island-axi installed on your PATH; npx only runs it from a temporary folder. To add them, run `npm install -g island-router-mcp`, then `island-axi setup hooks`.",
    );
    return {
      configured: false,
      detail: `Not installed (needs a global install): ${GLOBAL_INSTALL_HELP}`,
    };
  }

  const enableHooks = unwrapPrompt(
    prompts,
    await prompts.confirm({
      message:
        "Install island-axi SessionStart hooks for terminal coding agents (Claude Code / Codex / OpenCode)?",
      initialValue: true,
    }),
  );

  if (!enableHooks) {
    return {
      configured: false,
      detail: "Skipped (run `island-axi setup hooks` later if needed)",
    };
  }

  const execPath = path.join(path.dirname(deps.serverEntrypoint), "cli", "island-axi.js");
  const spin = prompts.spinner();
  spin.start("Installing island-axi SessionStart hooks...");
  try {
    const res = axiHooks.installHooks({ execPath, homeDir: deps.homeDir });
    const installed = [
      res.claude ? "Claude Code" : undefined,
      res.codex ? "Codex" : undefined,
      res.opencode ? "OpenCode" : undefined,
    ].filter((name): name is string => name !== undefined);

    if (installed.length === 0) {
      const reason = res.errors[0];
      spin.stop(
        `No SessionStart hooks were written${reason ? `: ${reason}` : ""}`,
        "warn",
      );
      prompts.info(`You can retry later with \`island-axi setup hooks\` or \`${COMPANION_SKILL_COMMAND}\`.`);
      return {
        configured: false,
        detail: `Not installed (${reason ?? "no agent config was updated"})`,
      };
    }

    const subset = installed.join(", ");
    spin.stop(`SessionStart hooks installed for ${subset}`, "pass");
    for (const error of res.errors) {
      prompts.warn(error);
    }
    prompts.info(`Companion agent skill: ${COMPANION_SKILL_COMMAND}`);
    return {
      configured: true,
      detail: `Installed for ${subset}`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    spin.stop(`Could not install SessionStart hooks: ${msg}`, "warn");
    prompts.info(`You can retry later with \`island-axi setup hooks\` or \`${COMPANION_SKILL_COMMAND}\`.`);
    return {
      configured: false,
      detail: `Skipped after warning (${msg})`,
    };
  }
}
