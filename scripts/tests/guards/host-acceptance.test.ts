/**
 * The rules scripts/host-acceptance.ts holds before the host-acceptance workflow boots a released libredb-studio with
 * a package from this repository: the archive matches its release's SHA256SUMS, it holds one payload directory with a
 * providers lock, the package replaces every version the release bundles and a package the release does not bundle
 * is refused, and a boot log counts only when it admits the package at this version and names no refusal of it.
 * `stage` is run end to end on a planted archive with a real package's build.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { admittedProblems, payloadDirectory, swapPackage, verifyArchive } from "../../host-acceptance";
import { REPOSITORY_ROOT } from "../helpers/planted-root";

const SCRIPT = path.join(REPOSITORY_ROOT, "scripts/host-acceptance.ts");
const PACKAGE = "providers/mtconnect";
const { name, version } = JSON.parse(readFileSync(path.join(REPOSITORY_ROOT, PACKAGE, "package.json"), "utf8"));

let scratch: string;
beforeAll(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "host-acceptance-test-"));
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** A payload directory as a release's archive holds it, with one bundled version of the package. */
function plantPayload(root: string, bundled: string = name): string {
  const payload = path.join(root, "libredb-studio-9.9.9");
  mkdirSync(path.join(payload, "providers", bundled, "0.0.1"), { recursive: true });
  writeFileSync(path.join(payload, "providers", bundled, "0.0.1", "package.json"), "{}");
  writeFileSync(path.join(payload, "providers", "providers.lock.json"), '{"lockVersion":2,"entries":[]}');
  return payload;
}

const ADMITTED = `[INFO ] [2026-12-12T14:25:29.477Z] {route=provider-boot, package=${name} ${version}, engines=mtconnect, directory=bundled} A provider package was admitted`;

describe("the archive", () => {
  test("matches the line SHA256SUMS states for its name, in either sum format", () => {
    const bytes = new TextEncoder().encode("archive");
    expect(() =>
      verifyArchive(bytes, "a.tar.gz", `${sha256(bytes)}  a.tar.gz\n${sha256("x")}  b.tar.gz\n`),
    ).not.toThrow();
    expect(() => verifyArchive(bytes, "a.tar.gz", `${sha256(bytes)} *a.tar.gz\n`)).not.toThrow();
  });

  test("is refused on a different sum, a missing line or a repeated one", () => {
    const bytes = new TextEncoder().encode("archive");
    expect(() => verifyArchive(bytes, "a.tar.gz", `${sha256("other")}  a.tar.gz\n`)).toThrow(
      `a.tar.gz: its SHA-256 is ${sha256(bytes)}, and SHA256SUMS states ${sha256("other")}`,
    );
    expect(() => verifyArchive(bytes, "a.tar.gz", `${sha256(bytes)}  b.tar.gz\n`)).toThrow(
      "SHA256SUMS names a.tar.gz 0 times; it must name it once",
    );
    expect(() => verifyArchive(bytes, "a.tar.gz", `${sha256(bytes)}  a.tar.gz\n${sha256(bytes)}  a.tar.gz\n`)).toThrow(
      "SHA256SUMS names a.tar.gz 2 times; it must name it once",
    );
  });

  test("holds one payload directory with a providers lock", () => {
    const one = mkdtempSync(path.join(scratch, "one-"));
    plantPayload(one);
    expect(payloadDirectory(one)).toBe(path.join(one, "libredb-studio-9.9.9"));
    const two = mkdtempSync(path.join(scratch, "two-"));
    plantPayload(two);
    mkdirSync(path.join(two, "extra"));
    expect(() => payloadDirectory(two)).toThrow(
      'the archive must hold one top-level directory; it holds ["extra","libredb-studio-9.9.9"]',
    );
    const unlocked = mkdtempSync(path.join(scratch, "unlocked-"));
    rmSync(path.join(plantPayload(unlocked), "providers", "providers.lock.json"));
    expect(() => payloadDirectory(unlocked)).toThrow("libredb-studio-9.9.9 holds no providers/providers.lock.json");
  });
});

describe("the swap", () => {
  test("replaces every bundled version with the published package at its version", () => {
    const payload = plantPayload(mkdtempSync(path.join(scratch, "swap-")));
    const published = mkdtempSync(path.join(scratch, "published-"));
    writeFileSync(path.join(published, "package.json"), '{"version":"new"}');
    swapPackage(payload, name, version, published);
    expect(readdirSync(path.join(payload, "providers", name))).toEqual([version]);
    expect(readFileSync(path.join(payload, "providers", name, version, "package.json"), "utf8")).toBe(
      '{"version":"new"}',
    );
  });

  test("refuses a package the release does not bundle", () => {
    const payload = plantPayload(mkdtempSync(path.join(scratch, "unbundled-")), "@libredb/provider-other");
    expect(() => swapPackage(payload, name, version, scratch)).toThrow(`${name}: the release does not bundle it`);
  });
});

describe("the boot log", () => {
  test("counts when it admits the package at this version and names no refusal of it", () => {
    expect(admittedProblems(`${ADMITTED}\n`, name, version)).toEqual([]);
  });

  test("is refused when the admitted line is missing, names another version, or a refusal names the package", () => {
    expect(admittedProblems("", name, version)).toEqual([`${name} ${version}: the log has 0 admitted lines, not 1`]);
    expect(admittedProblems(ADMITTED.replace(`${name} ${version}`, `${name} 0.0.1`), name, version)).toEqual([
      `${name} ${version}: the log has 0 admitted lines, not 1`,
    ]);
    const refusal = `[WARN ] {route=provider-boot} PROVIDER_DIGEST_MISMATCH: ${name} 0.0.1: its directory does not exist`;
    expect(admittedProblems(`${refusal}\n${ADMITTED}`, name, version)).toEqual([`${name}: refused: ${refusal}`]);
  });
});

describe("the command", () => {
  test("stages a planted archive: verified, extracted and the package built and swapped in", () => {
    const root = mkdtempSync(path.join(scratch, "stage-"));
    const source = path.join(root, "source");
    mkdirSync(source);
    plantPayload(source);
    const archive = path.join(root, "libredb-studio-standalone-9.9.9-linux-x64.tar.gz");
    expect(spawnSync("tar", ["-czf", archive, "-C", source, "libredb-studio-9.9.9"]).status).toBe(0);
    const sums = path.join(root, "SHA256SUMS");
    writeFileSync(sums, `${sha256(readFileSync(archive))}  ${path.basename(archive)}\n`);
    const run = spawnSync(process.execPath, [SCRIPT, "stage", archive, sums, PACKAGE, path.join(root, "out")], {
      cwd: REPOSITORY_ROOT,
      encoding: "utf8",
      timeout: 300_000,
    });
    expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: "" });
    const payload = run.stdout.trim();
    expect(payload).toBe(path.join(root, "out", "libredb-studio-9.9.9"));
    expect(readdirSync(path.join(payload, "providers", name))).toEqual([version]);
    for (const file of ["package.json", "libredb-provider.json", "dist"]) {
      expect({ file, present: existsSync(path.join(payload, "providers", name, version, file)) }).toEqual({
        file,
        present: true,
      });
    }

    writeFileSync(sums, `${sha256("tampered")}  ${path.basename(archive)}\n`);
    const tampered = spawnSync(process.execPath, [SCRIPT, "stage", archive, sums, PACKAGE, path.join(root, "out2")], {
      cwd: REPOSITORY_ROOT,
      encoding: "utf8",
    });
    expect(tampered.status).toBe(1);
    expect(tampered.stderr).toContain("and SHA256SUMS states");
  }, 300_000);

  test("checks a boot log, and exits 2 on a wrong command line", () => {
    const log = path.join(scratch, "boot.log");
    writeFileSync(log, `${ADMITTED}\n`);
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [SCRIPT, ...args], { cwd: REPOSITORY_ROOT, encoding: "utf8" });
    expect(run("admitted", log, PACKAGE)).toMatchObject({ status: 0, stdout: `${name} ${version} was admitted\n` });
    writeFileSync(log, "");
    expect(run("admitted", log, PACKAGE).status).toBe(1);
    expect(run("admitted", log).status).toBe(2);
    expect(run("other").status).toBe(2);
  });
});
