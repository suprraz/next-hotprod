# Notes for coding agents

- Start with [ARCHITECTURE.md](ARCHITECTURE.md): module map and the invariants every change must keep.
- Run `npm run check` (typecheck and tests) before proposing a change; engine tests take ~30 s.
- Security-relevant code: `src/manifest.ts`, `src/trust/`, `src/sources/install.ts`, `src/sources/http.ts`,
  the admit step in `src/engine.ts`. Changes there need a test that shows the attack still fails.
- No runtime dependencies, no TypeScript that Node can't strip (see CONTRIBUTING.md).
- Environment variables are read only in `src/config.ts`; document new ones in README.md.
