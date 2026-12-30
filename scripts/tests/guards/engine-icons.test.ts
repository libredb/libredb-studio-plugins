/**
 * No engine's icon holds the whole icon of another engine, unless the two icons are the same.
 *
 * An icon is a list of shapes that Studio draws one over the other. The shapes of a second icon left in the list still
 * make a valid manifest, and the engine then shows two pictures on top of each other. Engines that share one icon on
 * purpose, as the two types of InfluxDB do, state the same shapes.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ProviderManifest } from "@libredb/provider-sdk/manifest";
import { providerPackageDirectories } from "../../workspace-packages.mjs";
import { REPOSITORY_ROOT } from "../helpers/planted-root";

interface Drawn {
  readonly id: string;
  readonly presentation?: { readonly icon?: { readonly shapes: readonly unknown[] } };
}

/** Each engine whose icon holds all shapes of another's and more, as `<engine> holds the whole icon of <other>`. */
function heldIcons(engines: readonly Drawn[]): string[] {
  const icons = engines.flatMap(({ id, presentation }) =>
    presentation?.icon === undefined
      ? []
      : [{ id, shapes: new Set(presentation.icon.shapes.map((shape) => JSON.stringify(shape))) }],
  );
  return icons.flatMap(({ id, shapes }) =>
    icons
      .filter((other) => other.shapes.size < shapes.size && other.shapes.isSubsetOf(shapes))
      .map((other) => `${id} holds the whole icon of ${other.id}`),
  );
}

test("no engine of any provider package draws its icon over the whole icon of another", () => {
  const engines = (providerPackageDirectories(REPOSITORY_ROOT) as string[]).flatMap(
    (directory) =>
      (
        JSON.parse(
          readFileSync(path.join(REPOSITORY_ROOT, directory, "libredb-provider.json"), "utf8"),
        ) as ProviderManifest
      ).engines,
  );
  expect(heldIcons(engines)).toEqual([]);
  expect(engines.length).toBeGreaterThan(1);
});

test("a held icon is named with both engines, and the same icon twice is none", () => {
  const drawn = (id: string, ...lines: string[]): Drawn => ({
    id,
    presentation: { icon: { shapes: lines.map((d) => ({ path: { d } })) } },
  });
  expect(heldIcons([drawn("one", "M1 1", "M2 2"), drawn("two", "M3 3", "M2 2", "M1 1")])).toEqual([
    "two holds the whole icon of one",
  ]);
  expect(
    heldIcons([drawn("one", "M1 1", "M2 2"), drawn("two", "M2 2", "M1 1"), drawn("three", "M1 1", "M3 3")]),
  ).toEqual([]);
});
