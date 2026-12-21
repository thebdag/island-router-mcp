# src/parsers: CLI text → typed data

- Pure functions: `(raw: string) => Typed[]` (or an object). No SSH, file, process or `../` imports.
- Be resilient: skip lines you cannot parse; do not throw.
- Export the parser and its return type.
- Add a unit test in `test/` (usually `test/parsers.test.ts`) using real router output for each new rule.
