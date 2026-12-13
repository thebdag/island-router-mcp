import { configureAuditSink } from "../src/core/audit.js";
import { configureRouterLock } from "../src/core/routerLock.js";

// Write attempts in tests would otherwise print `[island-audit]` lines to stderr.
configureAuditSink(() => {});

// The cross-process router lock writes to ~/.island-router/locks; keep tests off the
// real home directory. Lock tests turn it back on with a temporary directory.
configureRouterLock({ enabled: false });
