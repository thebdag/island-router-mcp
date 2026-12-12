import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Never touch the developer's real OS keychain; tests inject an in-memory store.
    env: { ISLAND_KEYCHAIN: "off" },
    // Keep write-audit JSON lines out of test output; audit tests install their own sink.
    setupFiles: ["test/setup.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text", "json-summary", "lcov"],
      reportsDirectory: "coverage",
      thresholds: {
        statements: 80,
      },
    },
  },
});
