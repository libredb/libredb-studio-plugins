/**
 * Every provider package has a README.md, the page its registry entry shows, and the README's facts are the package's.
 *
 * The title is the package's name, the one sentence naming the engines names exactly the display names its
 * `libredb-provider.json` declares, in the manifest's order, it links exactly the documents of its `docs/` directory,
 * it names the SDK the package's source imports, and it names the licence its package.json states. So a README cannot
 * drift from the manifest it describes.
 *
 * Every engine a manifest declares has a document of its own, `docs/<engine id>.md`, which is where Studio links to.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PROVIDERS_DIRECTORY, SDK_DIRECTORY, workspacePackageDirectories } from "../workspace-packages.mjs";

const ROOT = path.resolve(import.meta.dir, "../..");

type Json = Record<string, unknown>;

function readJson(file: string): Json {
  return JSON.parse(readFileSync(path.join(ROOT, file), "utf8")) as Json;
}

/** The repository's web address, from the root package.json's `git+https://<host>/<path>.git` url. */
const REPOSITORY_WEB = (() => {
  const url = (readJson("package.json").repository as { url: string }).url;
  const web = /^git\+(https:\/\/.+)\.git$/.exec(url)?.[1];
  if (web === undefined) throw new Error(`the root package.json's repository url ${url} has no web address`);
  return web;
})();

/** "A", "A and B", "A, B and C". */
function englishList(names: readonly string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** Whether a file under `directory`, recursively, imports `specifier` or one of its subpaths. */
function imports(directory: string, specifier: string): boolean {
  return readdirSync(path.join(ROOT, directory), { recursive: true, withFileTypes: true }).some(
    (entry) =>
      entry.isFile() &&
      /\.(?:ts|mts)$/.test(entry.name) &&
      readFileSync(path.join(entry.parentPath, entry.name), "utf8").includes(`"${specifier}`),
  );
}

const PROVIDERS = workspacePackageDirectories(ROOT).filter((directory) => directory !== SDK_DIRECTORY);

describe("the provider package READMEs", () => {
  test("every provider package directory is read", () => {
    expect(PROVIDERS.length).toBeGreaterThan(0);
    expect(PROVIDERS.every((directory) => directory.startsWith(`${PROVIDERS_DIRECTORY}/`))).toBe(true);
  });

  for (const directory of PROVIDERS) {
    test(`${directory}/README.md states the package's name, engines, documents, SDK and licence`, () => {
      const readmeFile = path.join(ROOT, directory, "README.md");
      expect(existsSync(readmeFile)).toBe(true);
      const lines = readFileSync(readmeFile, "utf8").split("\n");
      const source = readJson(`${directory}/package.json`);
      const manifest = readJson(`${directory}/libredb-provider.json`);
      const name = String(source.name);

      expect(lines[0]).toBe(`# ${name}`);

      const engineLines = lines.filter((line) => line.includes("is the LibreDB Studio provider for"));
      const displayNames = (manifest.engines as readonly { displayName: string }[]).map((e) => e.displayName);
      expect(engineLines).toEqual([`\`${name}\` is the LibreDB Studio provider for ${englishList(displayNames)}.`]);

      const docsDirectory = path.join(ROOT, directory, "docs");
      const documents = existsSync(docsDirectory) ? readdirSync(docsDirectory).sort() : [];
      const linked = [...readFileSync(readmeFile, "utf8").matchAll(/\]\(([^)]*\/docs\/[^)]*)\)/g)].map((m) => m[1]);
      expect(linked).toEqual(documents.map((file) => `${REPOSITORY_WEB}/blob/main/${directory}/docs/${file}`));

      expect(imports(`${directory}/src`, "@libredb/provider-sdk")).toBe(true);
      expect(lines.some((line) => line.includes("`@libredb/provider-sdk`"))).toBe(true);

      expect(lines).toContain(`It is released under the ${String(source.license)} licence.`);
    });

    test(`${directory}/docs holds a document for each engine of the manifest`, () => {
      const engines = readJson(`${directory}/libredb-provider.json`).engines as readonly { id: string }[];
      expect(engines.length).toBeGreaterThan(0);
      const missing = engines
        .map(({ id }) => `${directory}/docs/${id}.md`)
        .filter((file) => !existsSync(path.join(ROOT, file)));
      expect(missing).toEqual([]);
    });
  }
});
