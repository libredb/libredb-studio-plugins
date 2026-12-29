/** The values of every type, as they were written: tests/fixtures/Fixture.java holds the same ones. */
import { describe, expect, test } from "bun:test";
import type { Column } from "mdb-reader";
import { readRows } from "../../src/reader/rows";
import { cellOf, typeOf } from "../../src/reader/values";
import { fixture } from "../helpers/fixtures";
import { codeOf, withDatabase } from "../helpers/opened";

const ALL = { columns: null, where: [], offset: 0, limit: null };
const read = (file: string, table: string) =>
  withDatabase(fixture(file), (reader) => {
    const found = readRows(reader.getTable(table), ALL, file.startsWith("access-97"));
    return { ...found, ...found.next() };
  });
const bytes = (...list: number[]) => Buffer.from(list);

const LEAST = [
  ...["least", false, 0, -32_768, -2_147_483_648, -1.5, -Number.MAX_VALUE, "-922337203685477.5808"],
  ...["-123456789012345678.0123456789", "-1234567890123456789012345678", "0100-01-01T12:45:00"],
  ...["00000000-0000-0000-0000-000000000000", "", "", bytes(), bytes()],
];
const GREATEST = [
  ...["greatest", true, 255, 32_767, 2_147_483_647, 0.1, Number.MAX_VALUE, "922337203685477.5807"],
  ...["123456789012345678.0123456789", "1234567890123456789012345678", "9999-12-31T23:59:59"],
  ...[
    "ffffffff-ffff-ffff-ffff-ffffffffffff",
    "ğüşıöç 漢字 \u{1F600}",
    "ğ".repeat(3_000),
    bytes(0, 1, 255),
    Buffer.alloc(10_000),
  ],
];
const DAY_BEFORE = [
  ...["day before", true, 7, -1, -1, 1e-7, 0.1, "-0.0001", "0.0000000001", "0", "1899-12-29T06:00:00"],
  ...["12345678-90ab-cdef-1234-567890abcdef", 'a\nb\t"c"', "<div>rich</div>", bytes(0, 1, 255), bytes(0, 1, 255)],
];
const DAY_ZERO = [
  ...["day zero", true, 7, 1, 1, 2, 1, "0.1000", "-0.5000000000", "7", "1899-12-30T00:00:00"],
  ...["12345678-90ab-cdef-1234-567890abcdef", "x", "y", bytes(0, 1, 255), bytes(0, 1, 255)],
];
// Access keeps no empty Yes/No: it is false.
const NONE = ["none", false, ...Array.from({ length: 14 }, () => null)];
const NEWER = [
  [BigInt("-9223372036854775808"), "0001-01-01T00:00:00.0000000"],
  [BigInt("9223372036854775807"), "9999-12-31T23:59:59.9999999"],
  [BigInt("9007199254740993"), "1899-12-29T06:00:00.0000001"],
  [BigInt("-1"), "2026-01-31T10:00:00.0000000"],
  [null, null],
];
const ROWS = [LEAST, GREATEST, DAY_BEFORE, DAY_ZERO, NONE];

describe("every value comes back as it was written", () => {
  test("in a file of Access 2003", () => {
    expect(read("orders-2003.mdb", "Types").rows).toEqual(ROWS);
  });

  test("in a file of Access 2019, with the two types it brought", () => {
    // The library writes the year of an extended date in local time, and the reader runs in UTC.
    const { TZ } = process.env;
    process.env.TZ = "UTC";
    try {
      expect(read("orders-2019.accdb", "Types").rows).toEqual(ROWS.map((row, at) => [...row, ...NEWER[at]!]));
    } finally {
      process.env.TZ = TZ;
    }
  });

  test("with the types in the words of Access", () => {
    expect(read("orders-2019.accdb", "Types").columns.map(({ type }) => type)).toEqual([
      ...["Short Text(10)", "Yes/No", "Byte", "Integer", "Long Integer", "Single", "Double", "Currency"],
      ...["Decimal(28,10)", "Decimal(28,0)", "Date/Time", "Replication ID", "Short Text(255)", "Long Text"],
      ...["Binary(16)", "OLE Object", "Large Number", "Date/Time Extended"],
    ]);
    const [id] = read("orders-2019.accdb", "Orders").columns;
    expect(id).toEqual({ name: "Id", type: "AutoNumber" });
    // One character takes one byte there, and two bytes later.
    expect(read("access-97.mdb", "Table1").columns[0]?.type).toBe("Short Text(50)");
  });
});

test("an early date with a time agrees with the extended date another program wrote beside it", () => {
  const { rows, columns } = read("extended-dates.accdb", "Table1");
  const at = (type: string) => columns.findIndex((column) => column.type === type);
  const [date, extended] = [at("Date/Time"), at("Date/Time Extended")];
  const early = rows.filter((row) => row[date] !== null && String(row[date]) < "1899-12-30");
  expect(early.length).toBeGreaterThan(0);
  for (const row of early) expect(String(row[extended])).toStartWith(String(row[date]).slice(0, 16));
});

test("a date outside the years of Access is no value", () => {
  const cell = (value: Date | string, type: "datetime" | "datetimextended") => codeOf(() => cellOf(value, type));
  const year = (number: number) => new Date(Date.UTC(2000, 0, 1) + (number - 2000) * 366 * 86_400_000);
  for (const other of [new Date(Number.NaN), new Date("0000-06-01"), year(20_000), year(-500)]) {
    expect(() => cellOf(other, "datetime")).toThrow();
  }
  expect(cell("0000.01.01 00:00:00.000000000", "datetimextended")).toEqual({ code: "damaged" });
  expect(cell("NaN.NaN.NaN NaN:NaN:NaN.000000000", "datetimextended")).toEqual({ code: "damaged" });
  expect(cellOf(new Date("2026-01-31T10:00:00.250Z"), "datetime")).toBe("2026-01-31T10:00:00.250");
});

test("a Single has the digits that tell it from every other one", () => {
  for (const [written, shown] of [
    [0.1, 0.1],
    [16_777_216, 16_777_216],
    [3.402_823_5e38, 3.402_823_5e38],
    [1.401_298_464_324_817e-45, 1e-45],
    [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
  ] as const) {
    expect(cellOf(Math.fround(written), "float")).toBe(shown);
  }
  for (let time = 0; time < 2_000; time += 1) {
    const single = Math.fround(Math.random() * 10 ** ((time % 60) - 30));
    expect(Math.fround(cellOf(single, "float") as number)).toBe(single);
  }
});

test("the types that are told apart by a mark of their column", () => {
  const column = (fields: Partial<Column>) => ({ autoLong: false, autoUUID: false, size: 0, ...fields }) as Column;
  expect(typeOf(column({ type: "repid", autoUUID: true }), false)).toBe("AutoNumber (GUID)");
  expect(typeOf(column({ type: "long", calculated: true }), false)).toBe("Calculated");
  expect(typeOf(column({ type: "complex" }), false)).toBe("Attachment or several values");
});
