#!/usr/bin/env node
/**
 * cli/install.ts — Executable entrypoint for `npx island-router-mcp`.
 * Launches the interactive guided installer with instant SIGINT (exit 130) handling.
 */

import { runInstaller } from "../installer/index.js";

process.once("SIGINT", () => {
  process.stdout.write("\nSetup cancelled. Goodbye!\n");
  process.exit(130);
});

const result = await runInstaller();
process.exit(result.exitCode);
