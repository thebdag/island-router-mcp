# test: Vitest

- Tests run with `ISLAND_KEYCHAIN=off` (`vitest.config.ts`): inject an in-memory credential store and never touch the real OS keychain.
- No real router: mock SSH. `test/live/` is the opt-in, read-only real-router suite (`npm run test:live`); a person runs it, never CI or `npm test`.
- Every fix gets a regression test. Coverage stays ≥ 80% statements (`npm run test:coverage`).
- Installer prompt-scripting helpers: `test/helpers/`.
