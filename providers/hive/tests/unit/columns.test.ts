/** The types and the values of a result, read from bytes the test's own codec wrote. */
import { describe, expect, test } from "bun:test";
import { columnsOf, MAX_COLUMNS, rowsOf } from "../../src/columns";
import { HiveError, MalformedError } from "../../src/errors";
import { decodeReply, type ThriftStruct } from "../../src/thrift/codec";
import { type FakeColumn, rowSet, schemaOf } from "../helpers/fake-hive";
import { type WireField, wireMessage, type WireValue } from "../helpers/wire";

function read(value: WireValue): ThriftStruct {
  const struct = decodeReply(wireMessage("C", 1, [[0, value]]), "C", 1).struct(0);
  if (struct === undefined) throw new Error("the value is no struct");
  return struct;
}

const cells = (type: number, values: readonly unknown[]) =>
  rowsOf(
    read({
      struct: rowSet(
        [type],
        values.map((value) => [value]),
      ),
    }),
    100,
    [{ typeId: type }],
  ).map(([cell]) => cell);

describe("the types", () => {
  test("each has its name, with its size where the server says one", () => {
    const columns: readonly FakeColumn[] = [
      ...[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 16, 17, 20, 21, 22, 99].map((type) => ({ name: "c", type })),
      { name: "c", type: 15, qualifiers: { scale: 18, precision: 38 } },
      { name: "c", type: 18, qualifiers: { characterMaximumLength: 10 } },
      { name: "c", type: 19, qualifiers: { characterMaximumLength: 5 } },
      { name: "c", type: 15 },
    ];
    expect(columnsOf(read(schemaOf(columns))).map(({ type }) => type)).toEqual([
      "boolean",
      "tinyint",
      "smallint",
      "int",
      "bigint",
      "float",
      "double",
      "string",
      "timestamp",
      "binary",
      "array",
      "map",
      "struct",
      "uniontype",
      "void",
      "date",
      "interval year to month",
      "interval day to second",
      "timestamp with local time zone",
      "type 99",
      "decimal(38,18)",
      "varchar(10)",
      "char(5)",
      "decimal",
    ]);
  });

  test("a column whose type is described another way than by a number is still a column", () => {
    const nested: WireValue = { struct: [[1, { list: [{ struct: [[2, { struct: [] }]] }], of: 12 }]] };
    const described: WireValue = {
      struct: [
        [1, { string: "c" }],
        [2, nested],
      ],
    };
    const columns = columnsOf(read({ struct: [[1, { list: [described], of: 12 }]] }));
    expect(columns.map(({ name, type }) => [name, type])).toEqual([["c", "unknown"]]);
    expect(rowsOf(read({ struct: rowSet([7], [["[1]"]]) }), 10, columns)).toEqual([["[1]"]]);
  });

  test("a result is refused past the most columns, and a schema without its columns is malformed", () => {
    const many = Array.from({ length: MAX_COLUMNS + 1 }, () => ({ name: "c", type: 3 }));
    expect(() => columnsOf(read(schemaOf(many)))).toThrow(HiveError);
    expect(() => columnsOf(read({ struct: [] }))).toThrow(MalformedError);
    expect(() => columnsOf(undefined)).toThrow(MalformedError);
  });
});

describe("the values", () => {
  test("every type arrives unchanged", () => {
    const largest = BigInt("9223372036854775807");
    expect(cells(0, [true, false, null])).toEqual([true, false, null]);
    expect(cells(1, [-128])).toEqual([-128]);
    expect(cells(2, [-32_768])).toEqual([-32_768]);
    expect(cells(3, [-2_147_483_648, null])).toEqual([-2_147_483_648, null]);
    expect(cells(4, [largest, -largest, 9_007_199_254_740_991, BigInt("9007199254740993")])).toEqual([
      "9223372036854775807",
      "-9223372036854775807",
      9_007_199_254_740_991,
      "9007199254740993",
    ]);
    expect(cells(15, ["12345678901234567890.123456789012345678"])).toEqual(["12345678901234567890.123456789012345678"]);
    expect(cells(7, ['çöğ\n"x"', ""])).toEqual(['çöğ\n"x"', ""]);
    expect(cells(10, ["[1,null,NaN]"])).toEqual(["[1,null,NaN]"]);
    expect(cells(16, ["whatever"])).toEqual([null]);
  });

  test("a value its type would not lead one to expect stays the server's text", () => {
    expect(cells(17, ["0000-00-00", "+12024-01-01"])).toEqual(["0000-00-00", "+12024-01-01"]);
    expect(cells(15, ["NaN"])).toEqual(["NaN"]);
    expect(cells(12, ['{"a":"b"c"}'])).toEqual(['{"a":"b"c"}']);
    expect(cells(99, ["anything"])).toEqual(["anything"]);
  });

  test("a binary value is its bytes in Studio's text for them", () => {
    expect(cells(9, [Buffer.from([0, 255, 128])])).toEqual([String.raw`\x00ff80`]);
  });

  test("a FLOAT is the shortest number of its 32 bits, and a DOUBLE is itself", () => {
    expect(cells(5, [Math.fround(1.1), 16_777_216, Math.fround(3.4e38), Math.fround(1 / 3), 0])).toEqual([
      1.1, 16_777_216, 3.4e38, 0.333_333_34, 0,
    ]);
    expect(cells(6, [Math.fround(1.1), Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])).toEqual([
      1.100000023841858,
      "NaN",
      "Infinity",
      "-Infinity",
    ]);
  });

  test("the nulls are read bit by bit, and a list that ends early says no more nulls", () => {
    const values = Array.from({ length: 20 }, (_, at) => (at % 3 === 0 ? null : at));
    expect(cells(3, values)).toEqual(values);
    const short: WireField[] = [
      [
        3,
        {
          list: [
            {
              struct: [
                [
                  4,
                  {
                    struct: [
                      [1, { list: [1, 2, 3].map((i32) => ({ i32 })), of: 8 }],
                      [2, { string: Buffer.of(2) }],
                    ],
                  },
                ],
              ],
            },
          ],
          of: 12,
        },
      ],
    ];
    expect(rowsOf(read({ struct: short }), 10)).toEqual([[1], [null], [3]]);
  });

  test("a set without columns or without values has no rows", () => {
    expect(rowsOf(undefined, 10)).toEqual([]);
    expect(rowsOf(read({ struct: [] }), 10)).toEqual([]);
    expect(rowsOf(read({ struct: rowSet([3, 7], []) }), 10, [{ typeId: 3 }, { typeId: 7 }])).toEqual([]);
  });

  test("uneven columns, another count of columns, more rows than asked and values of another type are malformed", () => {
    const column = (union: number, of: number, list: readonly WireValue[]): WireValue => ({
      struct: [[union, { struct: [[1, { list, of }]] }]],
    });
    const set = (...columns: readonly WireValue[]) => read({ struct: [[3, { list: columns, of: 12 }]] });
    const [one, two] = [{ i32: 1 }, { i32: 2 }];
    expect(() => rowsOf(set(column(4, 8, [one]), column(4, 8, [one, two])), 10)).toThrow(MalformedError);
    expect(() => rowsOf(set(column(4, 8, [one])), 10, [{ typeId: 3 }, { typeId: 3 }])).toThrow(MalformedError);
    expect(() => rowsOf(set(column(4, 8, [one, two])), 1)).toThrow(MalformedError);
    expect(() => rowsOf(set(column(5, 8, [one])), 10)).toThrow(MalformedError);
    expect(() => rowsOf(set({ struct: [] }), 10)).toThrow(MalformedError);
    expect(() => rowsOf(set({ struct: [[4, { struct: [] }]] }), 10)).toThrow(MalformedError);
  });
});
