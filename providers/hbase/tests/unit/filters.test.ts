import { describe, expect, test } from "bun:test";
import { behindPrefix } from "../../src/bytes";
import { all, cellsBehind, cellsOf, NAMES_ALONE, rowsBefore, rowsFrom, seekTo } from "../../src/filters";
import { type KeyOf, readFilter } from "../helpers/filter-reader";

const text = (filter: Buffer | undefined) => filter?.toString("latin1");
const bytes = (value: string) => Buffer.from(value, "latin1");
const key = (row: string, family = "d", qualifier = "q"): KeyOf => ({
  row: bytes(row),
  family: bytes(family),
  qualifier: bytes(qualifier),
});

test("a filter holds its bytes between quotes, a quote written twice", () => {
  expect(text(rowsFrom(bytes("it's")))).toBe("RowFilter(>=,'binary:it''s')");
  expect(text(rowsFrom(bytes("'\0\xff\\')")))).toBe("RowFilter(>=,'binary:''\0\xff\\'')')");
  expect(text(NAMES_ALONE)).toBe("KeyOnlyFilter()");
  expect(rowsBefore(bytes("b'")).map(text)).toEqual(["InclusiveStopFilter('b''')", "RowFilter(<,'binary:b''')"]);
  expect(text(all([NAMES_ALONE, rowsFrom(bytes("a"))]))).toBe("(KeyOnlyFilter()) AND (RowFilter(>=,'binary:a'))");
});

test("the cells behind a cell are those of a later row, family or qualifier", () => {
  expect(text(cellsBehind(key("r", "f", "q"), false))).toBe(
    "(RowFilter(>,'binary:r') OR (RowFilter(=,'binary:r') AND FamilyFilter(>,'binary:f')) OR (RowFilter(=,'binary:r') AND FamilyFilter(=,'binary:f') AND QualifierFilter(>,'binary:q')))",
  );
  expect(text(cellsBehind(key("r", "f", "q"), true))).toEndWith("QualifierFilter(>=,'binary:q')))");
});

test("named columns are any of them, and a family alone is all of it", () => {
  expect(
    text(
      cellsOf([
        { family: bytes("d"), qualifier: bytes("a'") },
        { family: bytes("e"), qualifier: undefined },
      ]),
    ),
  ).toBe("((FamilyFilter(=,'binary:d') AND QualifierFilter(=,'binary:a''')) OR FamilyFilter(=,'binary:e'))");
});

/** Bytes that would end a text or begin another filter, were they not kept as bytes. */
const HOSTILE = [
  "'",
  "''",
  "'''",
  "a'",
  "'a",
  "a'b",
  "\\",
  "\\'",
  ")",
  "')",
  "') OR KeyOnlyFilter() OR PrefixFilter('",
  " OR ",
  " AND ",
  "binary:",
  "\0",
  "\xff",
  "\xff'",
  ",",
  "",
];

test("whatever a row, a family and a qualifier hold, a filter passes the same cells as a comparison of bytes", () => {
  const cells = HOSTILE.flatMap((row) => HOSTILE.map((qualifier) => key(row, "d", qualifier)));
  const order = (left: KeyOf, right: KeyOf) =>
    Buffer.compare(left.row, right.row) ||
    Buffer.compare(left.family, right.family) ||
    Buffer.compare(left.qualifier, right.qualifier);
  const passed = (filter: Buffer) => {
    const { test: passes } = readFilter(filter);
    return cells.filter((cell) => passes(cell) === "pass");
  };
  for (const value of HOSTILE) {
    const at = bytes(value);
    expect(passed(rowsFrom(at))).toEqual(cells.filter(({ row }) => Buffer.compare(row, at) >= 0));
    expect(passed(all(rowsBefore(at)))).toEqual(cells.filter(({ row }) => Buffer.compare(row, at) < 0));
    expect(passed(cellsOf([{ family: bytes("d"), qualifier: at }]))).toEqual(
      cells.filter(({ qualifier }) => qualifier.equals(at)),
    );
    expect(passed(cellsOf([{ family: at, qualifier: undefined }]))).toEqual([]);
    for (const other of HOSTILE) {
      const place = key(value, "d", other);
      expect(passed(cellsBehind(place, false))).toEqual(cells.filter((cell) => order(cell, place) > 0));
      expect(passed(cellsBehind(place, true))).toEqual(cells.filter((cell) => order(cell, place) >= 0));
    }
  }
});

describe("the way to a row that is no text", () => {
  const prefixes = (filter: Buffer | undefined) =>
    [...(text(filter) ?? "").matchAll(/PrefixFilter\('((?:[^']|'')*)'\)/g)].map((match) =>
      Buffer.from(match[1] as string, "latin1").toString("hex"),
    );

  test("goes by the prefixes at it and behind it", () => {
    const { filter, onward } = seekTo(Buffer.from([0x61, 0xfe, 0xfd, 0x01]));
    expect(prefixes(filter)).toEqual(["61fefd", "61fefe", "61feff", "61ff"]);
    expect(onward?.toString("hex")).toBe("62");
  });
  test("is one where one byte stands behind the text, and goes on nowhere from 0xFF alone", () => {
    const only = seekTo(Buffer.from([0xff]));
    expect(prefixes(only.filter)).toEqual(["ff"]);
    expect(only.onward).toBeUndefined();
    expect(seekTo(Buffer.from([0x7f, 0x80])).onward?.toString("hex")).toBe("80");
    expect(prefixes(seekTo(Buffer.from([0xc2])).filter)).toHaveLength(62);
  });
  test("leaves out no row up to where rows go on", () => {
    for (const row of [
      [0x61, 0x80],
      [0x61, 0xc2, 0x27],
      [0x27, 0xff, 0x27],
      [0xf0, 0x00],
      [0x80, 0x80],
    ]) {
      const head = row.slice(
        0,
        row.findIndex((each) => each >= 0x80),
      );
      const end = behindPrefix(Buffer.from(head))?.toString("hex");
      let start: Buffer = Buffer.from(row);
      for (let asked = 0; ; asked += 1) {
        expect(asked).toBeLessThan(4);
        const { filter, onward } = seekTo(start);
        expect(filter.length).toBeLessThan(3_700);
        const { test: passes } = readFilter(filter);
        for (let byte = 0; byte < 65_536; byte += 37) {
          const other = Buffer.from([...head, byte >> 8, byte & 255]);
          const isMeant =
            Buffer.compare(other, start) >= 0 && (onward === undefined || Buffer.compare(other, onward) < 0);
          if (isMeant) expect(passes({ ...key(""), row: other })).toBe("pass");
        }
        if (onward === undefined || onward.toString("hex") === end) break;
        start = onward;
      }
    }
  });
  test("holds no prefix that a row of one byte less could be taken to be behind", () => {
    for (let second = 0; second < 256; second += 1) {
      const row = Buffer.from([0x61, 0xc1, second]);
      const [first = "", ...others] = prefixes(seekTo(row).filter);
      expect(row.toString("hex")).toStartWith(first);
      for (const prefix of [first, ...others]) expect(Number.parseInt(prefix.slice(-2), 16)).toBeGreaterThan(0x7f);
    }
  });
  test("holds no prefix from the stop on", () => {
    const row = Buffer.from([0x61, 0xc1, 0xb0]);
    expect(prefixes(seekTo(row, Buffer.concat([row, Buffer.alloc(1)])).filter)).toEqual(["61c1b0"]);
    expect(prefixes(seekTo(row, Buffer.from([0x61, 0xc1, 0xb2])).filter)).toEqual(["61c1b0", "61c1b1"]);
  });
  test("holds one prefix at the least, however long its text", () => {
    const head = Buffer.alloc(30_000, 0x61);
    const { filter, onward } = seekTo(Buffer.concat([head, Buffer.from([0xfe, 0x81])]));
    expect(filter).toHaveLength(head.length + "(PrefixFilter('__'))".length);
    expect(onward).toEqual(Buffer.concat([head, Buffer.from([0xfe, 0x82])]));
  });
});
