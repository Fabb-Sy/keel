import { cpSync, rmSync } from "node:fs";
import { defineConfig } from "tsdown";

// Single-file ESM bundle with every dependency inlined: the phone release artifact (RND 3.11).
// Migrations are copied next to it so `node dist/main.js migrate` works anywhere.
export default defineConfig({
  entry: { main: "src/main.ts" },
  format: "esm",
  platform: "node",
  target: "node24",
  outDir: "dist",
  clean: true,
  dts: false,
  sourcemap: true,
  minify: false,
  fixedExtension: false,
  // Inline every dependency and fail the build if the output still imports anything that is not
  // a Node built-in: the phone has no node_modules.
  deps: { alwaysBundle: [/.*/], onlyBundle: false, onlyImport: [] },
  outputOptions: { codeSplitting: false },
  hooks: {
    "build:done": () => {
      rmSync("dist/migrations", { recursive: true, force: true });
      cpSync("../../packages/db/drizzle", "dist/migrations", { recursive: true });
    },
  },
});
