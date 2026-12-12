import { configureAuditSink } from "../src/core/audit.js";

// Write attempts in tests would otherwise print `[island-audit]` lines to stderr.
configureAuditSink(() => {});
