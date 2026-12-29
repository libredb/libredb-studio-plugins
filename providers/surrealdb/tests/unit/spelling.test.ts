/** Values as SurrealQL: names and keys in their quotes, durations, moments, and every kind inside a key. */
import { describe, expect, test } from "bun:test";
import {
  spellDate,
  spellDatetime,
  spellDuration,
  spellFile,
  spellInterval,
  spellName,
  spellRange,
  spellRecordId,
  spellRegex,
  spellTime,
  spellUuid,
} from "../../src/spelling";
import type { WireKey, WireValue } from "../../src/wire-value";
import { int, list, NONE, record, text } from "../helpers/fake-server";

const key = (id: WireKey) => spellRecordId({ table: "person", id });

test.each([
  ["abc", "abc"],
  ["_x", "_x"],
  ["8", "`8`"],
  ["1a", "`1a`"],
  ["a-b", "`a-b`"],
  ["select", "`select`"],
  ["NONE", "`NONE`"],
  ["delete", "`delete`"],
  ["a`b", "`a\\`b`"],
  ["a\\b", "`a\\\\b`"],
  ["a\nb", "`a\\nb`"],
  ["\u00fc", "`\u00fc`"],
  ["", "``"],
])("the name %j", (name, written) => {
  expect(spellName(name)).toBe(written);
});

describe("a record id", () => {
  test.each<[WireKey, string]>([
    [{ id: "int64", int64: "9007199254740993" }, "person:9007199254740993"],
    [{ id: "int64" }, "person:0"],
    [{ id: "string", string: "a b" }, "person:`a b`"],
    [
      { id: "uuid", uuid: { bytes: Buffer.from("0195c1a0000070008000000000000001", "hex") } },
      "person:u'0195c1a0-0000-7000-8000-000000000001'",
    ],
    [{ id: "array", array: { values: [text("x"), int(1)] } }, "person:['x', 1]"],
    [
      {
        id: "object",
        object: {
          items: [
            { key: "a", value: int(1) },
            { key: "b c", value: int(2) },
          ],
        },
      },
      "person:{ a: 1, 'b c': 2 }",
    ],
    [{ id: "object" }, "person:{  }"],
    [{ id: "float64", float64: 1.5 }, "person:1.5f"],
    [{ id: "decimal", decimal: { value: "2.5" } }, "person:2.5dec"],
    [
      {
        id: "range",
        range: {
          start: { bound: "exclusive", exclusive: { id: "int64", int64: "1" } },
          end: { bound: "inclusive", inclusive: { id: "int64", int64: "5" } },
        },
      },
      "person:1>..=5",
    ],
  ])("%j", (id, written) => {
    expect(key(id)).toBe(written);
  });

  test("of a table whose name is no plain word", () => {
    expect(spellRecordId({ table: "ta ble", id: { id: "int64", int64: "1" } })).toBe("`ta ble`:1");
  });

  test("without a key, or with one of an unknown kind, is a failure", () => {
    expect(() => spellRecordId({ table: "a" })).toThrow("does not know");
    expect(() => key({ id: "vector" })).toThrow("the kind vector");
  });
});

test("every kind inside a key is written as SurrealQL", () => {
  const values: readonly (readonly [WireValue, string])[] = [
    [NONE, "NONE"],
    [{ value: "null" }, "NULL"],
    [{ value: "bool", bool: true }, "true"],
    [{ value: "bool" }, "false"],
    [text("it's\n\\"), "'it\\'s\\n\\\\'"],
    [{ value: "u64", u64: "7" }, "7"],
    [{ value: "i16", i16: -3 }, "-3"],
    [{ value: "float64", float64: 1 }, "1f"],
    [{ value: "float64", float64: -0 }, "-0f"],
    [{ value: "float64", float64: Number.NaN }, "NaN"],
    [{ value: "decimal", decimal: { value: "2" } }, "2dec"],
    [{ value: "bigdecimal", bigdecimal: { value: "2.50" } }, "<bigdecimal>'2.50'"],
    [{ value: "datetime", datetime: { seconds: "0" } }, "d'1970-01-01T00:00:00Z'"],
    [{ value: "timestamp", timestamp: {} }, "<timestamp>'1970-01-01T00:00:00'"],
    [{ value: "date", date: {} }, "<date>'1970-01-01'"],
    [{ value: "time", time: {} }, "<time>'00:00:00'"],
    [{ value: "interval", interval: {} }, "<interval>'PT0S'"],
    [{ value: "duration", duration: { seconds: "90" } }, "1m30s"],
    [{ value: "uuid", uuid: { bytes: Buffer.alloc(16) } }, "u'00000000-0000-0000-0000-000000000000'"],
    [{ value: "bytes", bytes: Buffer.from([0, 255]) }, 'b"00FF"'],
    [{ value: "record_id", record_id: { table: "p", id: { id: "int64", int64: "1" } } }, "p:1"],
    [{ value: "string_record_id", string_record_id: "p:1" }, "r'p:1'"],
    [{ value: "table", table: "p" }, "<table>'p'"],
    [{ value: "geometry", geometry: { geometry: "point" } }, '{type:"Point",coordinates:[0,0]}'],
    [{ value: "set", set: { values: [int(1)] } }, "<set>[1]"],
    [record({ a: list() }), "{ a: [] }"],
    [{ value: "range", range: { start: { bound: "unbounded" }, end: { bound: "unbounded" } } }, ".."],
    [{ value: "regex", regex: "a/b" }, "/a\\/b/"],
    [{ value: "file", file: { bucket: "b", key: "/k" } }, 'f"b:/k"'],
  ];
  for (const [value, written] of values) {
    expect(key({ id: "array", array: { values: [value] } })).toBe(`person:[${written}]`);
  }
  expect(() => key({ id: "array", array: { values: [{ value: "tensor" }] } })).toThrow("the kind tensor");
});

test("a range names its ends, and which of them it holds", () => {
  const bound = (kind: "inclusive" | "exclusive", value: number) => ({ bound: kind, [kind]: int(value) });
  const range = (start: object, end: object) => spellRange({ start, end });
  expect(range(bound("inclusive", 1), bound("exclusive", 5))).toBe("1..5");
  expect(range(bound("inclusive", 1), bound("inclusive", 5))).toBe("1..=5");
  expect(range(bound("exclusive", 1), { bound: "unbounded" })).toBe("1>..");
  expect(() => range({}, {})).toThrow("broke off");
});

test("a duration is written in the server's units, the largest first", () => {
  expect(spellDuration({})).toBe("0ns");
  expect(spellDuration({ seconds: "18434511689616000" })).toBe("584554531y");
  expect(spellDuration({ seconds: "31536000", nanos: 1_002_003 })).toBe("1y1ms2\u00b5s3ns");
  expect(spellDuration({ seconds: "-2", nanos: 500_000_000 })).toBe("-1s500ms");
  expect(spellDuration({ seconds: "-60" })).toBe("-1m");
  expect(() => spellDuration({ nanos: 1_000_000_000 })).toThrow("broke off");
});

test("a moment has the digits it needs, and the sign of a year outside four digits", () => {
  const at = (seconds: string, nanos = 0) => spellDatetime({ seconds, nanos });
  expect(at("1704067200", 500_000_000)).toBe("2024-01-01T00:00:00.5Z");
  expect(at("-1", 999_999_999)).toBe("1969-12-31T23:59:59.999999999Z");
  expect(at("-62198755200")).toBe("-0001-01-01T00:00:00Z");
  expect(at("-62167219200")).toBe("0000-01-01T00:00:00Z");
  expect(at("568971820800")).toBe("+20000-01-01T00:00:00Z");
  expect(at("951782400")).toBe("2000-02-29T00:00:00Z");
  expect(() => at("99999999999999999")).toThrow("broke off");
});

test("days agree with the runtime's calendar over the years it shares with the server's", () => {
  for (let days = -800_000; days <= 800_000; days += 997) {
    const known = new Date(days * 86_400_000).toISOString().slice(0, 10);
    if (!/^[+-]/.test(known)) expect(spellDate(days)).toBe(known);
  }
});

test("the ends of the calendar, a time and an interval", () => {
  expect(spellDate(-96_465_292)).toBe("-infinity");
  expect(spellDate(95_026_236)).toBe("infinity");
  expect(() => spellDate(95_026_237)).toThrow("broke off");
  expect(spellTime("86400000000000")).toBe("24:00:00");
  expect(() => spellTime("86400000000001")).toThrow("broke off");
  expect(spellInterval({ months: -1, days: 3, micros: "-1500000" })).toBe("P-1M3DT-1.5S");
});

test("a unique id has sixteen bytes", () => {
  expect(() => spellUuid({ bytes: Buffer.alloc(15) })).toThrow("broke off");
  expect(() => spellUuid({})).toThrow("broke off");
});

test("a file and a regular expression keep their own quotes apart", () => {
  expect(spellFile({ bucket: "b", key: '/a"b' })).toBe('f"b:/a\\"b"');
  expect(spellRegex("a\\/b/c")).toBe("/a\\/b\\/c/");
});
