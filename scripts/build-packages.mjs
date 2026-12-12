#!/usr/bin/env node
/**
 * Builds every provider package: `node build.mjs --outdir dist/<name>` in each `providers/<name>/`, one after
 * another, each writing its artifact (the manifest's `runtime.entry` and THIRD_PARTY_NOTICES.txt) under the
 * repository's `dist/<name>/`, which is emptied first. A package without a build.mjs is refused by name, and the
 * first build that fails stops the run with its exit code, so no partial set of artifacts passes.
 */
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { PROVIDERS_DIRECTORY, workspacePackageDirectories } from "./workspace-packages.mjs";

const root = path.resolve(import.meta.dirname, "..");
const providers = workspacePackageDirectories(root).filter((directory) =>
  directory.startsWith(`${PROVIDERS_DIRECTORY}/`),
);

for (const directory of providers) {
  const name = path.basename(directory);
  if (!existsSync(path.join(root, directory, "build.mjs"))) {
    console.error(`build: ${directory} has no build.mjs, so the package has no build to run.`);
    process.exit(1);
  }
  const outdir = path.join(root, "dist", name);
  rmSync(outdir, { recursive: true, force: true });
  const run = spawnSync(process.execPath, ["build.mjs", "--outdir", outdir], {
    cwd: path.join(root, directory),
    stdio: "inherit",
  });
  if (run.status !== 0) {
    console.error(`build: ${directory} failed (${run.signal ?? `exit ${run.status}`}).`);
    process.exit(run.status ?? 1);
  }
  console.log(`build: ${directory} -> dist/${name}`);
}
console.log(`build: ${providers.length} packages built.`);
