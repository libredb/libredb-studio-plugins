/** The request Studio writes for a table: it names its own place, quotes every name, and is a read that asks nothing. */
import { expect, test } from "bun:test";
import { surrealqlConfirmation } from "../../src/confirmation";
import { SURREALDB_FUNCTIONS, surrealqlTable } from "../../src/generators";
import { refusalOf } from "../../src/gate";
import { lex } from "../../src/lex";
import { placeText } from "../../src/use";

test("a table's records are read from its own place", () => {
  expect(surrealqlTable(["shop", "live", "person"])).toBe("USE NS `shop` DB `live`;\nSELECT * FROM `person` LIMIT 50;");
  expect(SURREALDB_FUNCTIONS.surrealdb.surrealqlSelect).toBe(surrealqlTable);
});

test.each(["a b", "a`b", "a\\b", "a'b", "select", "a.b", "1a", "-- x", "x` ; DELETE y; `", "a\nb"])(
  "a name such as %j stays a name",
  (name) => {
    const text = surrealqlTable(["shop", "live", name]);
    const placed = placeText(text, lex(text), { from: {}, heldTo: {}, token: false });
    expect(placed.scope).toEqual({ namespace: "shop", database: "live" });
    expect(refusalOf(placed.text, placed.lexed)).toBeUndefined();
    expect(surrealqlConfirmation(text)).toEqual({ kind: "operations", operations: [] });
  },
);
