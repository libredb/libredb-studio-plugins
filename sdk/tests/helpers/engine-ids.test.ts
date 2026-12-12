/**
 * The engine ids the SDK's "names no engine" guards read (`engineIds` in engine-ids.ts): every engine a provider
 * package's manifest declares, so a package serving several type-ids has each of them guarded. The root is planted in
 * a temporary directory.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { engineIds } from "./engine-ids";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A temporary root holding each of `files` (a repository-relative POSIX path to its text). */
function planted(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(path.join(tmpdir(), "engine-ids-"));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(root, ...file.split("/"));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  return root;
}

test("engine ids are every engine a provider package's manifest declares", () => {
  const root = planted({
    "sdk/package.json": "{}\n",
    "providers/alpha/package.json": "{}\n",
    "providers/alpha/libredb-provider.json": `${JSON.stringify({ engines: [{ id: "alpha" }, { id: "beta" }] })}\n`,
    "providers/gamma/package.json": "{}\n",
    "providers/gamma/libredb-provider.json": `${JSON.stringify({ engines: [{ id: "gamma" }] })}\n`,
  });

  expect(engineIds(root)).toEqual(new Set(["alpha", "beta", "gamma"]));
});

test("the repository's own engines are read from its providers directory", () => {
  const ids = engineIds();
  expect(ids.has("postgres")).toBe(true);
  expect(ids.has("mysql")).toBe(true);
});

test("a provider package with no manifest is refused by name", () => {
  const root = planted({
    "providers/alpha/package.json": "{}\n",
  });

  expect(() => engineIds(root)).toThrow("providers/alpha holds no libredb-provider.json");
});

test("a manifest with no engines array is refused by name", () => {
  const root = planted({
    "providers/alpha/libredb-provider.json": "{}\n",
  });

  expect(() => engineIds(root)).toThrow("providers/alpha/libredb-provider.json has no engines array");
});

test("an engine with no string id is refused by name", () => {
  const root = planted({
    "providers/alpha/libredb-provider.json": `${JSON.stringify({ engines: [{ id: 7 }] })}\n`,
  });

  expect(() => engineIds(root)).toThrow("providers/alpha/libredb-provider.json: engine 0 has no string id");
});
