/**
 * Every engine that edits in one Monaco language states the same row for it, the accent and the query language.
 *
 * Studio holds one row per editor language and refuses, at its start, a package that states another row for a language
 * its catalog or another package holds, so no connection of that package's engines opens.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ProviderManifest } from "@libredb/provider-sdk/manifest";
import { providerPackageDirectories } from "../../workspace-packages.mjs";
import { REPOSITORY_ROOT } from "../helpers/planted-root";

type Language = Pick<
  ProviderManifest["engines"][number]["editor"]["language"],
  "monacoId" | "accent" | "queryLanguage"
>;

/** Each language stated with more than one row, with the engines of each row; empty when every language has one. */
function differingRows(stated: readonly (readonly [engine: string, language: Language])[]): string[] {
  return [...Map.groupBy(stated, ([, { monacoId }]) => monacoId)].flatMap(([monacoId, users]) => {
    const rows = Map.groupBy(users, ([, { accent, queryLanguage }]) => `${accent} ${queryLanguage}`);
    if (rows.size === 1) return [];
    const each = [...rows].map(([row, engines]) => `${row} (${engines.map(([engine]) => engine).join(", ")})`);
    return [`${monacoId}: ${each.join(" and ")}`];
  });
}

test("every engine of every provider package states its editor language with the row the others state", () => {
  const stated = (providerPackageDirectories(REPOSITORY_ROOT) as string[]).flatMap((directory) => {
    const manifest = JSON.parse(
      readFileSync(path.join(REPOSITORY_ROOT, directory, "libredb-provider.json"), "utf8"),
    ) as ProviderManifest;
    return manifest.engines.map((engine) => [engine.id, engine.editor.language] as const);
  });
  expect(differingRows(stated)).toEqual([]);
  expect(stated.filter(([, { monacoId }]) => monacoId === "sql").length).toBeGreaterThan(1);
});

test("a language stated with another accent is found, naming both rows and their engines", () => {
  const sql = { monacoId: "sql", queryLanguage: "sql" } as const;
  expect(
    differingRows([
      ["one", { ...sql, accent: "border-hue-blue/40" }],
      ["two", { ...sql, accent: "border-hue-orange/40" }],
      ["three", { ...sql, accent: "border-hue-blue/40" }],
    ]),
  ).toEqual(["sql: border-hue-blue/40 sql (one, three) and border-hue-orange/40 sql (two)"]);
});
