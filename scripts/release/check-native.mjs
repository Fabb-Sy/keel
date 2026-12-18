// Inspect the packages that actually contributed code, excluding build tools and test fixtures
// elsewhere in the workspace. Run from the repository root after pnpm build.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const dist = resolve("apps/runtime/dist");
const read = (path) => readFileSync(path, "utf8");
const nativeTool = /\b(?:node-gyp|node-pre-gyp|prebuild(?:-install|ify)?)\b/;

function checkFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.name === "binding.gyp" || entry.name.endsWith(".node")) {
      throw new Error(`Native addon in runtime input: ${path}`);
    }
    if (entry.isDirectory() && entry.name !== "node_modules") checkFiles(path);
  }
}

checkFiles(dist);
const bundle = read(join(dist, "main.js"));
if (
  /process\.dlopen\s*\(|\.node["'`]|require\s*\(\s*["']bindings["']/.test(bundle) ||
  nativeTool.test(bundle)
) {
  throw new Error("Native loading or build code in main.js");
}

const { sources } = JSON.parse(read(join(dist, "main.js.map")));
const packages = new Set();
for (const source of sources) {
  // The last node_modules component identifies the package inside the pnpm store.
  const root = source.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1];
  if (root) packages.add(resolve(dist, root));
}
if (packages.size === 0) throw new Error("No bundled dependencies found in source map");

for (const root of packages) {
  const { name, scripts = {}, gypfile } = JSON.parse(read(join(root, "package.json")));
  const hooks = [scripts.preinstall, scripts.install, scripts.postinstall, scripts.prepare];
  if (gypfile || hooks.some((command) => nativeTool.test(command))) {
    throw new Error(`Native build in runtime package ${name}`);
  }
  checkFiles(root);
}
console.log(`Checked bundle and ${packages.size} dependencies for native addons`);
