/** The queries a click and Generate Query write: each passes the package's own gate. */
import { expect, test } from "bun:test";
import { descriptionOf } from "../../src/description";
import { soqlSelect, soqlTable } from "../../src/functions";
import { readStatement } from "../../src/gate";
import { describing, field } from "../helpers/org";

test.each(["Account", "Thing__c", "Rule__mdt", "Thing__History", "Big__b", "Order", "Group"])(
  "a click on %s reads every field of 50 records",
  (name) => {
    expect(soqlTable([name])).toBe(`SELECT FIELDS(ALL) FROM ${name} LIMIT 50`);
    readStatement(soqlTable([name]));
    readStatement(soqlSelect([name], [{ name: "Id", type: "id" }]));
  },
);

test("Generate Query names the fields but for compound ones and files", () => {
  const { columns } = descriptionOf(
    describing("Account", {
      fields: [
        field("Id", "id"),
        field("BillingAddress", "address"),
        field("BillingCity", "string", { length: 40 }),
        field("Place__c", "location"),
        field("Body", "base64"),
      ],
    }),
  );
  expect(soqlSelect(["Account"], columns)).toBe("SELECT\n  Id,\n  BillingCity\nFROM Account\nLIMIT 50");
});

test("it names 100 fields at most, and none where none is known", () => {
  const many = Array.from({ length: 300 }, (_, at) => ({ name: `F${at}__c`, type: "int" }));
  expect(soqlSelect(["A"], many).split("\n")).toHaveLength(103);
  for (const columns of [undefined, [], [{ name: "Body", type: "base64" }]]) {
    expect(soqlSelect(["A"], columns)).toBe(soqlTable(["A"]));
  }
});
