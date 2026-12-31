/** Which rows and cells a read answers, against the library's own read of the whole table. */
import { describe, expect, test } from "bun:test";
import type { Table, Value } from "mdb-reader";
import type { Condition } from "../../src/messages";
import { countRows, readRows, type RowsRequest } from "../../src/reader/rows";
import { changed, fixture } from "../helpers/fixtures";
import { codeOf, withDatabase } from "../helpers/opened";

const ORDERS = fixture("orders-2019.accdb");
const PLAIN: RowsRequest = { columns: null, where: [], offset: 0, limit: null };
const where = (column: string, operator: Condition["operator"], value: Condition["value"]) => ({
  column,
  operator,
  value,
});

/** All parts of a read. */
function parts(table: Table, request: Partial<RowsRequest> = {}) {
  const read = readRows(table, { ...PLAIN, ...request }, false);
  const batches = [read.next()];
  while (!batches.at(-1)!.done) batches.push(read.next());
  return { ...read, batches, rows: batches.flatMap(({ rows }) => rows), whole: batches.at(-1)!.whole };
}

const from = <T>(file: string, table: string, work: (table: Table) => T): T =>
  withDatabase(file, (reader) => work(reader.getTable(table)));

const ids = (request: Partial<RowsRequest>) =>
  from(ORDERS, "Orders", (table) => parts(table, { columns: ["Id"], ...request }).rows.map(([id]) => id));
const upTo = (count: number) => Array.from({ length: count }, (_, at) => at + 1);

describe("a page", () => {
  test("is the rows from its offset, at the start, inside, at the end and behind it", () => {
    const every = upTo(600);
    expect(ids({})).toEqual(every);
    for (const [offset, limit] of [
      [0, 10],
      [7, 10],
      [499, 3],
      [590, 10],
      [590, 20],
      [599, 1],
      [600, 10],
      [5_000, 10],
      [0, 0],
    ] as const) {
      expect(ids({ offset, limit })).toEqual(every.slice(offset, offset + limit));
    }
  });

  test("says that the table ends only where it was seen to", () => {
    const whole = (limit: number | null, offset = 0) =>
      from(ORDERS, "Orders", (table) => parts(table, { columns: ["Id"], limit, offset }).whole);
    expect([whole(null), whole(601), whole(10, 595)]).toEqual([true, true, true]);
    expect([whole(600), whole(10)]).toEqual([false, false]);
  });

  test("behind a filter is counted among the rows that meet it", () => {
    const paid = upTo(600).filter((id) => id % 2 === 1);
    const filter = [where("Paid", "eq", true)];
    expect(ids({ where: filter })).toEqual(paid);
    for (const [offset, limit] of [
      [0, 5],
      [7, 10],
      [295, 10],
      [300, 10],
      [900, 10],
    ] as const) {
      expect(ids({ where: filter, offset, limit })).toEqual(paid.slice(offset, offset + limit));
    }
  });
});

test("an answer is full at 500 rows, or at 256 KiB with the row that passes it", () => {
  from(ORDERS, "Orders", (table) => {
    expect(parts(table, { columns: ["Id"] }).batches.map(({ rows }) => rows.length)).toEqual([500, 100]);
  });
  const wide = parts(tableOf({ length: 9, text: "x".repeat(100_000) }), { columns: null });
  expect(wide.batches.map(({ rows }) => rows.length)).toEqual([3, 3, 3, 0]);
});

describe("the conditions", () => {
  test("are joined by and, on columns that are shown and on others", () => {
    const filter = [where("Customer", "eq", 2), where("Weight", "gte", 10), where("Weight", "lt", 12)];
    const expected = upTo(600).filter((id) => (id - 1) % 3 === 1 && (id - 1) / 4 >= 10 && (id - 1) / 4 < 12);
    expect(ids({ where: filter })).toEqual(expected);
  });

  test("read a Replication ID once, so the one that is shown is the one that was found", () => {
    const guid = "12345678-90ab-cdef-1234-000000000005";
    const rows = from(
      ORDERS,
      "Orders",
      (table) => parts(table, { columns: ["Ref", "Id"], where: [where("Ref", "eq", guid)] }).rows,
    );
    expect(rows).toEqual([[guid, 6]]);
  });

  test("find a long text that is shown too", () => {
    const rows = from(
      ORDERS,
      "Orders",
      (table) => parts(table, { columns: ["Id", "Note"], where: [where("Note", "contains", "xxx")] }).rows,
    );
    expect(rows).toEqual([[6, "x".repeat(50_000)]]);
  });

  test("count what they find", () => {
    from(ORDERS, "Orders", (table) => {
      expect(countRows(table, [where("Note", "eq", null)])).toEqual({ count: 6, unmatched: 0 });
      expect(codeOf(() => countRows(table, [where("Nota", "eq", null)]))).toEqual({ code: "no-column" });
    });
  });
});

describe("rows that were changed after they were written", () => {
  test("deleted ones are left out and moved ones come once", () => {
    for (const file of [ORDERS, fixture("orders-2003.mdb")]) {
      from(file, "Changed", (table) => {
        const { rows } = parts(table);
        const kept = Array.from({ length: 300 }, (_, id) => id).filter((id) => id % 10 !== 3);
        expect(rows.map(([id]) => Number(id)).sort((a, b) => a - b)).toEqual(kept);
        expect(rows.length).toBe(table.rowCount);
        expect(rows.find(([id]) => id === 57)).toEqual([57, "moved 57 ".repeat(20)]);
      });
    }
  });

  test("in a file of Access 97 too", () => {
    for (const [file, name] of [
      ["access-97-deleted.mdb", "Table"],
      ["access-97-moved.mdb", "Table1"],
    ] as const) {
      from(fixture(file), name, (table) => {
        const { rows } = parts(table);
        expect(rows.length).toBe(table.rowCount);
        expect(rows).toEqual(table.getData().map((row) => Object.values(row)) as never);
      });
    }
  });

  test("a row older than a column holds nothing in it, and No where it is a Yes/No", () => {
    for (const file of [ORDERS, fixture("orders-2003.mdb")]) {
      from(file, "Grown", (table) => {
        const later = Array.from({ length: 6 }, () => null);
        expect(parts(table).rows).toEqual([
          [1, "old 1", null, false, null, ...later],
          [2, "old 2", null, false, null, ...later],
          [3, "old 3", null, false, null, ...later],
          [4, "new 4", 40, true, "text 4", 0.5, 1.5, 2.5, 3.5, 4.5, 5.5],
        ]);
        expect(parts(table, { columns: ["Id"], where: [where("Later", "eq", null)] }).rows).toEqual([[1], [2], [3]]);
      });
    }
  });
});

describe("the columns", () => {
  test("come in the order they were asked for", () => {
    from(ORDERS, "Orders", (table) => {
      const { columns, rows, leftOut } = parts(table, { columns: ["Weight", "Id"], limit: 1 });
      expect({ columns, rows, leftOut }).toEqual({
        columns: [
          { name: "Weight", type: "Double" },
          { name: "Id", type: "AutoNumber" },
        ],
        rows: [[0, 1]],
        leftOut: [],
      });
    });
  });

  test("that are not read are left out and named, and refused where they are asked for", () => {
    for (const [file, table, names] of [
      [ORDERS, "Orders", ["Total"]],
      [fixture("calculated.accdb"), "Table1", undefined],
      [fixture("several-values.accdb"), "Table1", undefined],
    ] as const) {
      from(file, table, (own) => {
        const { leftOut, columns } = parts(own, { limit: 1 });
        if (names !== undefined) expect(leftOut).toEqual([...names]);
        expect(leftOut.length).toBeGreaterThan(0);
        expect(columns.length + leftOut.length).toBe(own.columnCount);
        for (const name of leftOut) {
          expect(codeOf(() => parts(own, { columns: [name] }))).toEqual({ code: "no-column" });
          expect(codeOf(() => parts(own, { where: [where(name, "eq", null)] }))).toEqual({ code: "no-column" });
        }
      });
    }
  });

  test("of a name that is there twice, or that no row may hold, are left out", () => {
    const columns = [column("a"), { ...column("a"), type: "ole" }, column("__proto__")];
    const { leftOut, columns: shown } = parts(tableOf({ length: 1, text: "x", columns }));
    expect(shown).toEqual([{ name: "a", type: "Long Text" }]);
    expect(leftOut).toEqual(["a", "__proto__"]);
    const none = tableOf({ length: 1, text: "x", columns: [column("__proto__")] });
    expect(codeOf(() => parts(none))).toEqual({ code: "nothing-to-read" });
  });
});

test("of two columns with one name the first is read, by a condition as well", () => {
  const twice = changed("orders-2019.accdb", "twice", (bytes) => {
    const [weight, amount] = ["Weight", "Amount"].map((name) => Buffer.from(name, "utf16le"));
    for (let at = bytes.indexOf(weight!); at !== -1; at = bytes.indexOf(weight!, at)) amount!.copy(bytes, at);
    return bytes;
  });
  const amounts = (file: string) =>
    from(
      file,
      "Orders",
      (table) => parts(table, { columns: ["Id", "Amount"], where: [where("Amount", "gte", "598")], limit: 5 }).rows,
    );
  expect(from(twice, "Orders", (table) => parts(table).leftOut)).toContain("Amount");
  expect(amounts(twice)).toHaveLength(2);
  expect(amounts(twice)).toEqual(amounts(ORDERS));
});

describe("a cell that cannot be read", () => {
  // The page of the long text at order 6 holds what no page of a table does.
  const damaged = changed("orders-2019.accdb", "page", (bytes) => {
    const at = bytes.indexOf(Buffer.from("x".repeat(1_500), "utf16le"));
    expect(at).toBeGreaterThan(0);
    return bytes.fill(0xff, at - (at % 4096), at - (at % 4096) + 4096);
  });

  test("is #Error between two that can, and is counted", () => {
    from(damaged, "Orders", (table) => {
      const { rows, batches } = parts(table, { columns: ["Id", "Note", "Weight"], limit: 7 });
      expect(rows.slice(4)).toEqual([
        [5, "note 4", 1],
        [6, "#Error", 1.25],
        [7, "note 6", 1.5],
      ]);
      expect(batches).toMatchObject([{ unread: 1, unmatched: 0 }]);
    });
  });

  test("meets no condition, and is counted apart", () => {
    from(damaged, "Orders", (table) => {
      for (const condition of [where("Note", "ne", "x"), where("Note", "ne", null), where("Note", "contains", "")]) {
        expect(countRows(table, [condition])).toEqual({ count: 593, unmatched: 1 });
      }
      expect(countRows(table, [where("Note", "eq", null)])).toEqual({ count: 6, unmatched: 1 });
    });
  });
});

const column = (name: string) => ({ name, type: "memo", autoLong: false, autoUUID: false, nullable: true, size: 0 });

/** A table of the library with rows of one long text, for what no sample file holds. */
function tableOf({
  length,
  text,
  columns = [column("text")],
}: {
  length: number;
  text: string;
  columns?: object[];
}): Table {
  const row = (): Value => text;
  return {
    getColumns: () => columns,
    records: (_: readonly string[], offset = 0) => Array.from({ length: length - offset }, () => row).values(),
  } as unknown as Table;
}

test("a row is counted cell by cell as it stands in the answer, and refused at 16 MiB", () => {
  const eight = 8 * 1_048_576;
  const two = [column("a"), column("b")];
  expect(parts(tableOf({ length: 1, text: "x".repeat(eight - 10), columns: two })).rows).toHaveLength(1);
  expect(codeOf(() => parts(tableOf({ length: 1, text: "x".repeat(eight), columns: two })))).toEqual({
    code: "row-too-large",
  });
  // A control character takes six bytes of the answer.
  const controls = tableOf({ length: 1, text: "\u0001".repeat(3 * 1_048_576) });
  expect(codeOf(() => parts(controls))).toEqual({ code: "row-too-large" });
});
