/**
 * The two products of the package (src/product.ts): each engine id of the manifest has one, and what a product says of
 * itself names it alone.
 */
import { describe, expect, test } from "bun:test";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { SQL_GRAMMARS } from "../../src/grammar";
import { PRODUCTS, productOf } from "../../src/product";
import { TRINO_DIALECTS } from "../../src/transport";

/** Every text `value` holds, however deep. */
function textsOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return typeof value === "object" && value !== null ? Object.values(value).flatMap(textsOf) : [];
}

describe("the products", () => {
  test("each engine id of the manifest has a product, a dialect and a grammar, and the other way round", () => {
    const ids = manifest.engines.map(({ id }) => id).sort();
    for (const table of [PRODUCTS, TRINO_DIALECTS, SQL_GRAMMARS]) expect(Object.keys(table).sort()).toEqual(ids);
    for (const id of ids) expect(productOf(id).dialect.id).toBe(id as "trino" | "presto");
  });

  test("an engine id the package does not declare is refused by name, also one every object answers for", () => {
    expect(() => productOf("hive")).toThrow('This package serves no engine "hive"');
    expect(() => productOf("toString")).toThrow('This package serves no engine "toString"');
  });

  test.each([
    ["trino", "Presto"],
    ["presto", "Trino"],
  ])("what %s says of itself never names %s, but where it names the server that answered in its place", (id, other) => {
    const { dialect, model, statements, closedAgent, otherServer } = productOf(id);
    const words = textsOf({ dialect, model, statements, closedAgent });
    expect(words.filter((text) => text.includes(other))).toEqual([]);
    expect(otherServer.sentence).toBe(`This server is ${other}: choose ${other} as the connection's type.`);
  });
});
