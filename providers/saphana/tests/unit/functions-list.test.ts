/**
 * The functions a query can call on a new database of SAP HANA 2.0, each on one side: it only reads, or the read-only
 * gate refuses it by name. An entry without a side fails here, so a newer list is not taken over unread.
 */
import { expect, test } from "bun:test";
import { refuseWrite } from "../../src/read-only";
import list from "../fixtures/functions.json" with { type: "json" };

test("every function has a side, and the gate holds the refused ones, bare and quoted", () => {
  const entries = Object.entries(list.functions);
  expect(entries.length).toBeGreaterThan(270);
  for (const [name, side] of entries) {
    const calls = [
      `SELECT ${name}(1) FROM DUMMY`,
      `SELECT "${name}" (1) FROM DUMMY`,
      `SELECT ${name.toLowerCase()}(1) FROM DUMMY`,
    ];
    const refused = calls.map((call) => refuseWrite(call) !== undefined);
    expect([name, side, refused]).toEqual([name, side, refused.map(() => side === "refused")]);
    expect(["reads", "refused"]).toContain(side);
  }
});
