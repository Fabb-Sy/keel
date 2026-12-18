import { defineConfig } from "vitest/config";

// Runs every workspace project from the root (`pnpm vitest`). CI uses `pnpm test`,
// which runs each package's own `vitest run` through Turborepo.
export default defineConfig({
  test: {
    projects: ["packages/*", "apps/*"],
  },
});
