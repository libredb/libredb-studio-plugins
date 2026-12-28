#!/usr/bin/env bun
/**
 * The Bun that runs this script must be the one package.json's `packageManager` pins.
 * Every oven-sh/setup-bun step of the workflows reads that pin through `bun-version-file: package.json`, and the action
 * treats a file it cannot read as a warning and then installs the latest Bun, so the step directly after each of them
 * runs this script, which turns that drift into a failed job (scripts/tests/guards/bun-version-pin.test.ts holds the
 * order). `bun run gate` runs it first, so a gate on another Bun stops before it measures anything.
 * The `lint`, `typecheck`, `format` and `format:fix` scripts run it first too, before the Bun built-in each calls. On a
 * Bun before 1.5, `bun lint --no-script` is not a built-in, so it runs the `lint` script again, without end, and this
 * check stops that chain at its first level. A Bun before 1.5 has a `bun check` and a `bun fmt` of its own (Bun 1.4.5
 * lists and checks this tree with its `bun fmt`), which must not decide the verdict of `typecheck`, `format` or
 * `format:fix`.
 * Ported from the version check of libredb-studio's scripts/ci-install.sh.
 *
 * Run: bun scripts/check-bun-version.ts
 * It reads the package.json beside its own scripts/ folder, prints the version and exits 0 when the running Bun is the
 * pinned one, prints why to the error stream and exits 1 when it is another, exits 1 through the uncaught error when
 * package.json is missing or is not JSON, and exits 2 when package.json pins no Bun version or the command line has an
 * argument.
 * The command line compares `Bun.version`, which ends in no carriage return; `bunVersionProblem` also takes the output
 * of `bun --version` read by a shell, which ends in one under Git Bash on Windows, for a caller that passes that.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

const PIN = /^bun@(\d+\.\d+\.\d+)$/;

/** The version a `packageManager` value pins, or why it pins none: only `bun@<major>.<minor>.<patch>` pins one. */
export function pinnedBunVersion(packageManager: unknown): { version: string } | { problem: string } {
  const match = typeof packageManager === "string" ? PIN.exec(packageManager) : null;
  if (match === null) {
    return {
      problem: `package.json packageManager is ${JSON.stringify(packageManager)}, not bun@<major>.<minor>.<patch>`,
    };
  }
  return { version: match[1] as string };
}

/**
 * Why the running Bun is not the pinned one, or undefined when it is. `running` is a version as `Bun.version` gives it
 * or as `bun --version` prints it; one carriage return at its end, which bun.exe prints under Git Bash, is not part of
 * the version.
 */
export function bunVersionProblem(running: string, pinned: string): string | undefined {
  const version = running.endsWith("\r") ? running.slice(0, -1) : running;
  if (version === pinned) return undefined;
  return `The running Bun is ${version}; package.json packageManager pins ${pinned}.`;
}

if (import.meta.main) {
  if (process.argv.length !== 2) {
    console.error("Usage: bun scripts/check-bun-version.ts");
    process.exit(2);
  }
  const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, "..", "package.json"), "utf8")) as {
    packageManager?: unknown;
  };
  const pin = pinnedBunVersion(manifest.packageManager);
  if ("problem" in pin) {
    console.error(pin.problem);
    process.exit(2);
  }
  const problem = bunVersionProblem(Bun.version, pin.version);
  if (problem !== undefined) {
    console.error(problem);
    process.exit(1);
  }
  console.log(`Bun ${Bun.version}`);
}
