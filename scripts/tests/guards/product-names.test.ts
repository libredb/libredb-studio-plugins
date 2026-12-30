/**
 * No engine names a product by the display name of another engine.
 *
 * Studio reads a product of `compatibility` that has another name than its engine as a server the engine reaches by the
 * same protocol, and lists it as one. A product with the name of another connection type would stand there twice: as an
 * engine of its own and as a relative of this one.
 *
 * A package for a product that another engine lists as a relative today therefore takes that entry out there.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ProviderManifest } from "@libredb/provider-sdk/manifest";
import { providerPackageDirectories } from "../../workspace-packages.mjs";
import { REPOSITORY_ROOT } from "../helpers/planted-root";

type Named = {
  readonly engines: readonly Pick<ProviderManifest["engines"][number], "id" | "displayName">[];
  readonly compatibility: readonly Pick<ProviderManifest["compatibility"][number], "engine" | "product">[];
};

/** Each product that has the display name of another engine, as `<engine>: <product> is <other engine>`. */
function borrowedNames(manifests: readonly Named[]): string[] {
  const engineOf = new Map(
    manifests.flatMap(({ engines }) => engines.map(({ id, displayName }) => [displayName, id] as const)),
  );
  return manifests.flatMap(({ compatibility }) =>
    compatibility.flatMap(({ engine, product }) => {
      const other = engineOf.get(product);
      return other === undefined || other === engine ? [] : [`${engine}: ${product} is ${other}`];
    }),
  );
}

test("no engine of any provider package names a product by another engine's display name", () => {
  const manifests = (providerPackageDirectories(REPOSITORY_ROOT) as string[]).map(
    (directory) =>
      JSON.parse(
        readFileSync(path.join(REPOSITORY_ROOT, directory, "libredb-provider.json"), "utf8"),
      ) as ProviderManifest,
  );
  expect(borrowedNames(manifests)).toEqual([]);
  expect(manifests.flatMap(({ compatibility }) => compatibility).length).toBeGreaterThan(1);
});

test("a product with another engine's name is found in the same package and in another one", () => {
  const engines = [
    { id: "one", displayName: "One" },
    { id: "onetable", displayName: "One (table model)" },
  ];
  const own = [
    { engine: "one", product: "One" },
    { engine: "one", product: "One Local" },
  ];
  expect(borrowedNames([{ engines, compatibility: own }])).toEqual([]);
  expect(
    borrowedNames([
      { engines, compatibility: [...own, { engine: "onetable", product: "One" }] },
      { engines: [{ id: "two", displayName: "Two" }], compatibility: [{ engine: "two", product: "One" }] },
    ]),
  ).toEqual(["onetable: One is one", "two: One is one"]);
});
