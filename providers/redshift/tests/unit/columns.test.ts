/** The columns of a result and their cells, each from the text the server writes. */
import { expect, test } from "bun:test";
import { MAX_COLUMNS, readColumns, readRow } from "../../src/columns";
import { MalformedError } from "../../src/errors";
import { type Col, columns, row } from "../helpers/messages";

const described = (cols: readonly Col[]) => readColumns(columns(cols).subarray(5));
/** The type and the value of one cell whose column has the number `oid`. */
function cell(oid: number, text: string | null, modifier = -1): [string, unknown] {
  const cols = described([["a", oid, modifier]]);
  return [cols[0]?.type ?? "", readRow(row([text]).subarray(5), cols)[0]];
}

test.each([
  [16, "t", "boolean", true],
  [16, "f", "boolean", false],
  [16, "maybe", "boolean", "maybe"],
  [21, "-7", "smallint", -7],
  [23, "42", "integer", 42],
  [23, "", "integer", ""],
  [23, "1.5", "integer", "1.5"],
  [20, "9007199254740991", "bigint", 9_007_199_254_740_991],
  [20, "9007199254740992", "bigint", "9007199254740992"],
  [20, "-9223372036854775808", "bigint", "-9223372036854775808"],
  [26, "4294967295", "oid", 4_294_967_295],
  [700, "1.5", "real", 1.5],
  [701, "1e-7", "double precision", 1e-7],
  [701, "NaN", "double precision", "NaN"],
  [701, "-Infinity", "double precision", "-Infinity"],
  [701, " ", "double precision", " "],
  [1082, "2025-01-31", "date", "2025-01-31"],
  [1114, "2025-01-31 10:00:00.123456", "timestamp", "2025-01-31 10:00:00.123456"],
  [1184, "2025-01-31 10:00:00+03", "timestamptz", "2025-01-31 10:00:00+03"],
  [4000, '{"a":12345678901234567890}', "super", '{"a":12345678901234567890}'],
  [6551, "616263", "varbyte", "616263"],
  [99_999, "x", "oid 99999", "x"],
  [23, null, "integer", null],
])("a cell of type %i with the text %p is %s %p", (oid, text, type, value) => {
  expect(cell(oid, text)).toEqual([type, value]);
});

test("a type states the length and the digits the server gave it", () => {
  expect(cell(1043, "a", 54)[0]).toBe("varchar(50)");
  expect(cell(1043, "a")[0]).toBe("varchar");
  expect(cell(1042, "a ", 14)).toEqual(["char(10)", "a "]);
  expect(cell(1700, "12345678901234567890.10", ((38 << 16) | 2) + 4)).toEqual([
    "numeric(38,2)",
    "12345678901234567890.10",
  ]);
  expect(cell(1700, "1")[0]).toBe("numeric");
});

test("bytes that are not UTF-8 are shown with the character that stands for them", () => {
  const cols = described([["a"]]);
  const content = Buffer.concat([row(["ab"]).subarray(5, 11), Buffer.of(0xff, 0x62)]);
  expect(readRow(content, cols)).toEqual(["\ufffdb"]);
});

test("a description or a row that does not hold together is not the protocol", () => {
  const whole = columns([["a"], ["b"]]).subarray(5);
  expect(() => readColumns(whole.subarray(0, -1))).toThrow(MalformedError);
  expect(() => readColumns(Buffer.concat([whole, Buffer.of(0)]))).toThrow(MalformedError);
  expect(() => readColumns(Buffer.from([0xff, 0xff]))).toThrow(MalformedError);
  expect(() => readColumns(Buffer.from([(MAX_COLUMNS + 1) >> 8, (MAX_COLUMNS + 1) & 0xff]))).toThrow(MalformedError);
  const binary = Buffer.from(whole);
  binary.writeInt16BE(1, whole.length - 2);
  expect(() => readColumns(binary)).toThrow(MalformedError);
  const cols = readColumns(whole);
  expect(() => readRow(row(["a"]).subarray(5), cols)).toThrow(MalformedError);
  expect(() => readRow(Buffer.from([0, 2, 0x7f, 0xff, 0xff, 0xff, 1]), cols)).toThrow(MalformedError);
  expect(() => readRow(Buffer.from([0, 2, 0xff, 0xff, 0xff, 0xfe, 1]), cols)).toThrow(MalformedError);
});
