import { defineConfig } from "vitest/config";

// Opt-in, read-only checks against a real router: `ISLAND_LIVE_TEST=1 npm run test:live`.
// Never part of `npm test` or CI. See test/live/router.live.test.ts.
export default defineConfig({
  test: {
    include: ["test/live/**/*.live.test.ts"],
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
