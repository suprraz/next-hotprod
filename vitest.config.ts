import { defineConfig } from "vitest/config";

export default defineConfig({
  // The engine tests start real Node servers; give them room on a slow machine.
  test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 },
});
