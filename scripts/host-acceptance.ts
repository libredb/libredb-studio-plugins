#!/usr/bin/env bun
/**
 * Host acceptance: a provider package from this repository, booted by the latest released libredb-studio as a
 * bundled package. The released standalone archive is checked against its release's SHA256SUMS, the package is built
 * in its published form and put in place of the version the archive bundles, and the caller then relocks the
 * directory with the released `providers lock` and boots the repacked archive (scripts/host-acceptance-boot.sh).
 * A package the host refuses does not stop its boot, so a health answer proves nothing: `admitted` reads the boot log
 * for the package's admitted line and for any refusal naming it.
 *
 * Measured on 2026-12-12 against @libredb/studio 2.0.0: an archive whose providers directory holds a version its lock
 * does not name boots and refuses the package (PROVIDER_DIGEST_MISMATCH); the same directory relocked boots and
 * admits it.
 *
 * Run:
 *   bun scripts/host-acceptance.ts stage <archive.tar.gz> <SHA256SUMS> providers/<name> <out directory>
 *     verifies, extracts into <out directory>, swaps the package in and prints the payload's directory;
 *   bun scripts/host-acceptance.ts admitted <boot log> providers/<name>
 *     exits 0 when the log admits the package at this repository's version and names no refusal of it.
 * A failed rule prints why to the error stream and exits 1; any other command line exits 2.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { writePublishedPackage } from "./release/published-form";

const REPOSITORY_ROOT = path.resolve(import.meta.dir, "..");
const REPOSITORY_URL = "git+https://github.com/libredb/libredb-studio-plugins.git";

/** Refuses an archive whose SHA-256 is not the one its release's SHA256SUMS states for its file name. */
export function verifyArchive(archive: Uint8Array, archiveName: string, sums: string): void {
  const lines = sums
    .split("\n")
    .map((line) => line.trim().split(/\s+\*?/))
    .filter((fields) => fields[1] === archiveName);
  if (lines.length !== 1) {
    throw new Error(`SHA256SUMS names ${archiveName} ${lines.length} times; it must name it once`);
  }
  const actual = createHash("sha256").update(archive).digest("hex");
  if (lines[0]?.[0] !== actual) {
    throw new Error(`${archiveName}: its SHA-256 is ${actual}, and SHA256SUMS states ${lines[0]?.[0]}`);
  }
}

/** The one top-level directory an extracted archive holds. */
export function payloadDirectory(extracted: string): string {
  const entries = readdirSync(extracted);
  if (entries.length !== 1) {
    throw new Error(`the archive must hold one top-level directory; it holds ${JSON.stringify(entries.sort())}`);
  }
  const payload = path.join(extracted, entries[0] as string);
  if (!existsSync(path.join(payload, "providers", "providers.lock.json"))) {
    throw new Error(`${entries[0]} holds no providers/providers.lock.json`);
  }
  return payload;
}

/**
 * Puts a published package in place of every version of it the payload bundles. The package must be bundled already:
 * the host refuses a package in another directory that serves a bundled engine, so a package the release does not
 * bundle cannot be accepted this way.
 */
export function swapPackage(payload: string, name: string, version: string, published: string): void {
  const directory = path.join(payload, "providers", name);
  if (!existsSync(directory)) throw new Error(`${name}: the release does not bundle it`);
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  cpSync(published, path.join(directory, version), { recursive: true });
}

/** Every reason a boot log does not show the package admitted, in the host's log line format. */
export function admittedProblems(log: string, name: string, version: string): string[] {
  const problems: string[] = [];
  const admitted = log
    .split("\n")
    .filter((line) => line.includes(`package=${name} ${version},`) && line.endsWith("A provider package was admitted"));
  if (admitted.length !== 1) problems.push(`${name} ${version}: the log has ${admitted.length} admitted lines, not 1`);
  for (const line of log.split("\n")) {
    if (/PROVIDER_[A-Z_]+/.test(line) && line.includes(name)) problems.push(`${name}: refused: ${line.trim()}`);
  }
  return problems;
}

function packageJson(directory: string): { name: string; version: string } {
  return JSON.parse(readFileSync(path.join(REPOSITORY_ROOT, directory, "package.json"), "utf8"));
}

/** Builds providers/<name> and writes its published form into a fresh directory, answered. */
function buildPublished(directory: string): string {
  const build = mkdtempSync(path.join(tmpdir(), "host-acceptance-build-"));
  const run = spawnSync("node", ["build.mjs", "--outdir", build], {
    cwd: path.join(REPOSITORY_ROOT, directory),
    encoding: "utf8",
    timeout: 300_000,
  });
  if (run.status !== 0) throw new Error(`${directory}: its build failed (${run.status ?? run.signal}): ${run.stderr}`);
  const out = path.join(mkdtempSync(path.join(tmpdir(), "host-acceptance-published-")), "package");
  writePublishedPackage({
    packageDirectory: path.join(REPOSITORY_ROOT, directory),
    buildDirectory: build,
    licenseFile: path.join(REPOSITORY_ROOT, "LICENSE"),
    out,
    directory,
    repositoryUrl: REPOSITORY_URL,
  });
  rmSync(build, { recursive: true, force: true });
  return out;
}

function stage(archive: string, sums: string, directory: string, out: string): string {
  verifyArchive(readFileSync(archive), path.basename(archive), readFileSync(sums, "utf8"));
  mkdirSync(out, { recursive: true });
  const extract = spawnSync("tar", ["-xzf", archive, "-C", out], { encoding: "utf8" });
  if (extract.status !== 0) throw new Error(`tar could not extract ${archive}: ${extract.stderr}`);
  const payload = payloadDirectory(out);
  const { name, version } = packageJson(directory);
  const published = buildPublished(directory);
  swapPackage(payload, name, version, published);
  rmSync(path.dirname(published), { recursive: true, force: true });
  return payload;
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === "stage" && args.length === 4) {
      const [archive, sums, directory, out] = args as [string, string, string, string];
      console.log(stage(archive, sums, directory, out));
    } else if (command === "admitted" && args.length === 2) {
      const [log, directory] = args as [string, string];
      const { name, version } = packageJson(directory);
      const problems = admittedProblems(readFileSync(log, "utf8"), name, version);
      if (problems.length > 0) throw new Error(problems.join("\n"));
      console.log(`${name} ${version} was admitted`);
    } else {
      console.error(
        "Usage: bun scripts/host-acceptance.ts stage <archive.tar.gz> <SHA256SUMS> providers/<name> <out directory>\n" +
          "       bun scripts/host-acceptance.ts admitted <boot log> providers/<name>",
      );
      process.exit(2);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
