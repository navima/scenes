import { defineConfig } from "vitest/config";

// Writes about 9 GB of temporary data, so it is kept out of the default run.
export default defineConfig({
  test: { include: ["tests/savefile/**/*.large.ts"], testTimeout: 900_000, hookTimeout: 900_000 },
});
