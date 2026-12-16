import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Live router checks run only via `npm run test:live` (vitest.live.config.ts).
    exclude: [...configDefaults.exclude, "test/live/**"],
    // Never touch the developer's real OS keychain; tests inject an in-memory store.
    // Blank ISLAND_READ_ONLY so a shell that exports it doesn't block the mocked writes.
    env: { ISLAND_KEYCHAIN: "off", ISLAND_READ_ONLY: "" },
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
