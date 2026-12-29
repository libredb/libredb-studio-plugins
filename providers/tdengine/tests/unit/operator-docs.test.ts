/** The limits docs/tdengine.md states for an operator are the constants of the package's source. */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };

const PACKAGE = path.join(import.meta.dir, "..", "..");
const DOC = readFileSync(path.join(PACKAGE, "docs", "tdengine.md"), "utf8");
const SOURCE = readdirSync(path.join(PACKAGE, "src"))
  .map((file) => readFileSync(path.join(PACKAGE, "src", file), "utf8"))
  .join("\n");

test("the table of limits states the source's constants", () => {
  const rows = [...DOC.matchAll(/^\| [^|]+ \| `(\d+)` \| `([A-Z_]+)` \|$/gm)];
  expect(rows.length).toBe(12);
  for (const [, value, name] of rows) {
    // A constant two modules have, such as the time of a step, has one value in both.
    const stated = [...SOURCE.matchAll(new RegExp(`\\bconst ${name} = ([\\d_]+);`, "g"))].map((match) =>
      Number(match[1]!.replaceAll("_", "")),
    );
    expect([name, [...new Set(stated)]]).toEqual([name, [Number(value)]]);
  }
});

test("the document names the tested versions and the default port", () => {
  const versions = manifest.compatibility[0]!.tested.map(({ version }) => version);
  expect(DOC).toContain(`the open source packages of TDengine ${versions.join(" and ")}.`);
  expect(DOC).toContain(`Default \`${manifest.engines[0]!.connection.defaults.port}\`.`);
});
