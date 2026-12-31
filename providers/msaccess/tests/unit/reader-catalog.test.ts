/** What a file says of itself, and what of it stays in the file: the text a link signs in with, and where it leads. */
import { describe, expect, test } from "bun:test";
import {
  describeTable,
  describeTables,
  linkOf,
  linksOf,
  listTables,
  tableNames,
  tableOf,
} from "../../src/reader/catalog";
import { changed, fixture } from "../helpers/fixtures";
import { codeOf, withDatabase } from "../helpers/opened";

const ORDERS = fixture("orders-2019.accdb");
const TABLES = [
  { name: "Customers", rows: 3 },
  { name: "Orders", rows: 600 },
  { name: "Types", rows: 5 },
  { name: "Grown", rows: 4 },
  { name: "Changed", rows: 270 },
  { name: "Say \"hi\" \\ 'now'", rows: 1 },
];

test("the tables come with the number of rows their definitions hold, and the links apart from them", () => {
  for (const file of [ORDERS, fixture("orders-2003.mdb")]) {
    expect(withDatabase(file, listTables)).toEqual({
      tables: TABLES,
      tableCount: 6,
      linked: ["Elsewhere"],
      linkedCount: 1,
    });
  }
});

describe("a link", () => {
  test("is its name, its kind and the name of the other table", () => {
    withDatabase(ORDERS, (reader) => {
      expect(linkOf(reader, "Elsewhere")).toEqual({ kind: "file", table: "Table1" });
      expect(codeOf(() => linkOf(reader, "Orders"))).toEqual({ code: "no-link" });
    });
    withDatabase(fixture("odbc-link.accdb"), (reader) => {
      expect(linksOf(reader)).toEqual([{ name: "Ordrar", kind: "odbc", table: "dbo.Ordrar" }]);
    });
  });

  test("whose sign-in is in the file shows none of it in any answer", () => {
    withDatabase(fixture("odbc-link.accdb"), (reader) => {
      const stored = reader.getTable("MSysObjects").getData({ columns: ["Connect"] });
      expect(JSON.stringify(stored)).toContain("DummyPassword");
      const answers = [
        listTables(reader),
        describeTables(reader, 100, false),
        linksOf(reader),
        linkOf(reader, "Ordrar"),
        codeOf(() => tableOf(reader, "Ordrar")),
        codeOf(() => tableOf(reader, "MSysObjects")),
      ];
      for (const word of ["Dummy", "PWD", "UID", "DSN", "ODBC;", "SERVER"]) {
        expect(JSON.stringify(answers).toUpperCase()).not.toContain(word.toUpperCase());
      }
    });
  });
});

test("a table is one the tree shows: no system table, no link, and none in another case", () => {
  withDatabase(ORDERS, (reader) => {
    expect(tableOf(reader, "Orders").rowCount).toBe(600);
    for (const [name, code] of [
      ["MSysObjects", "system-table"],
      ["msysobjects", "system-table"],
      ["MSysNone", "system-table"],
      ["Elsewhere", "linked-table"],
      ["orders", "no-table"],
      ["", "no-table"],
      ["__proto__", "no-table"],
    ] as const) {
      expect(codeOf(() => tableOf(reader, name))).toEqual({ code });
    }
    expect(tableNames(reader).some((name) => name.startsWith("MSys"))).toBe(false);
  });
});

describe("a description", () => {
  test("holds the columns, whether each is read, and the relationships, enforced or not", () => {
    const [orders] = withDatabase(ORDERS, (reader) => describeTable(reader, "Orders", false)).details;
    expect(orders?.columns.slice(0, 2)).toEqual([
      { name: "Id", type: "AutoNumber", nullable: expect.any(Boolean), readable: true },
      { name: "Customer", type: "Long Integer", nullable: true, readable: true },
    ]);
    expect(orders?.columns.at(-1)).toMatchObject({ name: "Total", type: "Calculated", readable: false });
    expect(orders?.references).toEqual([{ column: "Customer", table: "Customers", referenced: "Id" }]);
    const [grown] = withDatabase(ORDERS, (reader) => describeTable(reader, "Grown", false)).details;
    expect(grown?.references).toEqual([{ column: "Id", table: "Customers", referenced: "Id" }]);
  });

  test("of all tables stops at the most that was asked for", () => {
    withDatabase(ORDERS, (reader) => {
      const all = describeTables(reader, 100, false);
      expect(all.details.map(({ name }) => name)).toEqual(TABLES.map(({ name }) => name));
      expect(all).toMatchObject({ left: 0, damaged: 0 });
      const two = describeTables(reader, 2, false);
      expect(two.details.map(({ name }) => name)).toEqual(["Customers", "Orders"]);
      expect(two.left).toBe(4);
    });
  });
});

test("a table whose definition is damaged is listed without a number, and the others stay", () => {
  // The definition of a table begins its page with 2, 1 and its rows at 16: the one with 270 rows is filled with zeros.
  const damaged = changed("orders-2019.accdb", "definition", (bytes) => {
    for (let at = 0; at < bytes.length; at += 4096) {
      if (bytes[at] === 2 && bytes.readUInt32LE(at + 16) === 270) bytes.fill(0, at, at + 4096);
    }
    return bytes;
  });
  withDatabase(damaged, (reader) => {
    expect(listTables(reader).tables).toEqual(TABLES.map((each) => (each.rows === 270 ? { name: each.name } : each)));
    const { details, damaged: count, left } = describeTables(reader, 100, false);
    expect(details.map(({ name }) => name)).toEqual(TABLES.filter(({ rows }) => rows !== 270).map(({ name }) => name));
    expect([count, left]).toEqual([1, 0]);
    expect(() => describeTable(reader, "Changed", false)).toThrow();
  });
});
