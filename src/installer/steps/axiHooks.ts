/**
 * installer/steps/axiHooks.ts — Optional `island-axi` SessionStart hook wiring via
 * `axi-sdk-js` + companion skill installation guidance (REQ-015).
 */

import { unwrapPrompt, type InstallerDeps } from "../prompts.js";

export interface AxiHooksStepResult {
  configured: boolean;
  detail: string;
}

export const COMPANION_SKILL_COMMAND =
  "npx skills add thebdag/island-router-mcp --skill island-axi";

export async function runAxiHooksStep(deps: InstallerDeps): Promise<AxiHooksStepResult> {
  const { prompts, axiHooks } = deps;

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

  const spin = prompts.spinner();
  spin.start("Installing island-axi SessionStart hooks...");
  try {
    axiHooks.installHooks();
    spin.stop("island-axi SessionStart hooks installed or already up to date", "pass");
    prompts.info(`Companion agent skill: ${COMPANION_SKILL_COMMAND}`);
    return {
      configured: true,
      detail: "Installed or up to date",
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
