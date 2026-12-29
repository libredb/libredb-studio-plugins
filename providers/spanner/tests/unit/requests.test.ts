/** The statements a click writes in GoogleSQL: each part of a name in its own quotes, and no column no query answers. */
import { expect, test } from "bun:test";
import { readStatement } from "../../src/statement-kind";
import { writeReason } from "../../src/read-only";
import { spannerSelect, spannerTable } from "../../src/requests";

test("a table is read with its first rows", () => {
  expect(spannerTable(["Singers"])).toBe("SELECT * FROM `Singers` LIMIT 50;");
  expect(spannerTable(["sales.Orders"])).toBe("SELECT * FROM `sales`.`Orders` LIMIT 50;");
});

test("a query names each column but a TOKENLIST", () => {
  const columns = [
    { name: "select", type: "STRING(5)" },
    { name: "Tok", type: "TOKENLIST" },
    { name: "a", type: "INT64" },
  ];
  expect(spannerSelect(["sales.Orders"], columns)).toBe("SELECT\n  `select`,\n  `a`\nFROM `sales`.`Orders`\nLIMIT 50;");
  expect(spannerSelect(["T"], [{ name: "Tok", type: "TOKENLIST" }])).toBe("SELECT * FROM `T` LIMIT 50;");
});

test("both pass the check of a read-only connection", () => {
  for (const text of [spannerTable(["sales.Orders"]), spannerSelect(["T"], [{ name: "delete", type: "INT64" }])]) {
    expect(writeReason(readStatement(text, "g"))).toBeUndefined();
  }
});

test("a quote and a backslash in a name are written as GoogleSQL reads them", () => {
  expect(spannerTable(["a`b\\c"])).toBe("SELECT * FROM `a\\`b\\\\c` LIMIT 50;");
});
