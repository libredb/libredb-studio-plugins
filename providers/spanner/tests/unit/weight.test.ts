/** What stands in memory at once of a result, a part and the row it goes on with, and the most it may be. */
import { describe, expect, test } from "bun:test";
import { readPart, ResultBudget, type SpannerField, type SpannerType, type WireValue } from "../../src/part-decoder";
import { RowAssembler } from "../../src/rows";
import { hasNumbered, MAX_AT_ONCE, numberedBytes, weightOf } from "../../src/weight";
import { inChild } from "../helpers/child";
import { type FakePart, services, value } from "../helpers/fake-spanner";

const method = services().ExecuteStreamingSql as unknown as { readonly responseSerialize: (part: object) => Buffer };
const read = (part: FakePart) => readPart(method.responseSerialize(part), new ResultBudget());
const sum = (weights: readonly number[]) => weights.reduce((all, each) => all + each, 0);

const INT: SpannerType = { code: "INT64" };
const TEXT: SpannerType = { code: "STRING" };
const arrayOf = (element: SpannerType): SpannerType => ({ code: "ARRAY", element });
const structOf = (...names: string[]): SpannerType => ({
  code: "STRUCT",
  fields: names.map((name) => ({ name, type: INT })),
});
const TOO_LARGE = "more than 96 MiB of values at once";

test("a value weighs as much where it is read as where it waits for its rest", () => {
  const object = { structValue: { fields: { "7": value("Ada"), list: { listValue: { values: [value(1)] } } } } };
  const empty = { listValue: { values: [] } };
  const nested = { listValue: { values: [value("ağ漢"), empty, value(null), value(true), object] } };
  const { values, weight } = read({ values: [value("text"), nested, value(1.5)] });

  expect(weight).toBe(sum(values.map(weightOf)));
  expect(weight).toBe(16 * 16 + 4 * 48 + 320 + 2 * "textağ漢7Adalist".length);
});

test("a part is weighed by itself, whatever its result had before", () => {
  const budget = new ResultBudget();
  const part = (text: string) => method.responseSerialize({ values: [value(text)] });
  expect([readPart(part("four"), budget).weight, readPart(part("one"), budget).weight]).toEqual([40, 38]);
});

test.each([
  ["34", 320],
  ["0", 320],
  ["4294967294", 320],
  ["4294967295", 0],
  ["5551234567", 0],
  ["034", 0],
  ["1.5", 0],
  ["-1", 0],
  ["id", 0],
])("a struct with a field named %s takes %d bytes beside its values", (name, bytes) => {
  const type = arrayOf(structOf(name, "id"));
  expect(hasNumbered(type)).toBe(bytes > 0);
  expect(numberedBytes(type, [["1", "2"], null, ["3", "4"]])).toBe(2 * bytes);
});

test("a field named by a number counts in a struct inside another, and once for each value that has it", () => {
  const inner = arrayOf(structOf("1", "2"));
  const type: SpannerType = {
    code: "STRUCT",
    fields: [
      { name: "id", type: INT },
      { name: "3", type: inner },
    ],
  };
  expect(hasNumbered(type)).toBe(true);
  expect(
    numberedBytes(type, [
      "1",
      [
        ["1", "2"],
        ["3", "4"],
      ],
    ]),
  ).toBe(3 * 256 + 5 * 64);
  expect(numberedBytes(type, ["1"])).toBe(320);
  expect(hasNumbered({ code: "STRUCT", fields: [{ name: "list", type: inner }] })).toBe(true);
});

test("each further field named by a number takes 64 bytes, so that structs of twelve months are read", () => {
  const months = Array.from({ length: 12 }, (_, at) => String(at + 1));
  expect(numberedBytes(structOf(...months), months)).toBe(256 + 12 * 64);
  const values = [Array.from({ length: 50_000 }, () => [...months])];
  const rows = new RowAssembler([{ name: "v", type: arrayOf(structOf(...months)) }]);
  expect(rows.take({ values, chunked: false, weight: weightOf(values[0]!) })).toHaveLength(1);
});

const fields: readonly SpannerField[] = [
  { name: "id", type: INT },
  { name: "tags", type: arrayOf(arrayOf(TEXT)) },
];
const part = (weight: number, values: WireValue[], chunked = false) => ({ values, chunked, weight });

describe("a row that goes on through the parts", () => {
  test("is read up to the most of its bytes and refused past it", () => {
    const rows = new RowAssembler(fields);
    rows.take(part(500, ["1", [["a"]]], true));
    rows.take(part(MAX_AT_ONCE - 500, [[["b"]]], true));

    let refusal: unknown;
    try {
      rows.take(part(1, [[["c"]]], true));
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toMatchObject({ kind: "byte-budget-refusal", message: expect.stringContaining(TOO_LARGE) });
  });

  test("counts nothing of the rows that were whole before it", () => {
    const rows = new RowAssembler(fields);
    for (let at = 0; at < 4; at += 1) {
      expect(rows.take(part(MAX_AT_ONCE - 1_000, [String(at), [["a"]], "9"]))).toHaveLength(1);
      expect(rows.take(part(100, [[["b"]]]))).toEqual([[9, [["b"]]]]);
    }
  });

  test("counts its own beginning where that waits behind whole ones", () => {
    const rows = new RowAssembler(fields);
    const waiting = weightOf("2") + weightOf([["b"], ["c"]]);
    expect(rows.take(part(MAX_AT_ONCE, ["1", [["a"]], "2", [["b"], ["c"]]], true))).toHaveLength(1);
    expect(rows.take(part(MAX_AT_ONCE - waiting, [[["d"]]], true))).toEqual([]);

    expect(() => rows.take(part(1, [[["e"]]], true))).toThrow(TOO_LARGE);
  });
});

test("the fields named by a number are counted before the rows of a part are made, and in every column", () => {
  const columns = [
    { name: "id", type: INT },
    { name: "v", type: arrayOf(structOf("34")) },
  ];
  // Made anew for each, since a list becomes what is shown of it.
  const values = (): WireValue[] => ["1", [["1"], ["2"]], "2", [["3"]], "3", [["4"]]];
  expect(new RowAssembler(columns).take(part(MAX_AT_ONCE - 4 * 320, values()))).toHaveLength(3);
  expect(() => new RowAssembler(columns).take(part(MAX_AT_ONCE - 4 * 320 + 1, values()))).toThrow(TOO_LARGE);
  // The row that is not whole is not shown yet, and counts as it is read.
  expect(new RowAssembler(columns).take(part(MAX_AT_ONCE - 3 * 320, values(), true))).toHaveLength(2);
  const beginning = new RowAssembler(columns);
  beginning.take(part(1_000, ["1"], true));
  expect(beginning.take(part(MAX_AT_ONCE - 1_000 - 320, ["2", [["1"]], "3"], true))).toHaveLength(1);
  const longer = new RowAssembler(columns);
  longer.take(part(1_000, ["1"], true));
  expect(() => longer.take(part(MAX_AT_ONCE - 1_000 - 319, ["2", [["1"]], "3"], true))).toThrow(TOO_LARGE);
});

describe("a part", () => {
  const sized = (tag: number, body: Buffer) => {
    const length: number[] = [];
    let left = body.length;
    for (; left > 127; left = Math.floor(left / 128)) length.push((left % 128) | 128);
    return Buffer.concat([Buffer.from([tag, ...length, left]), body]);
  };
  const EMPTY = Buffer.from([0x12, 2, 0x32, 0]);

  test("of many small rows with empty arrays is read", () => {
    const row = Buffer.concat([sized(0x12, sized(0x1a, Buffer.from("7"))), EMPTY, EMPTY, EMPTY]);
    const read = readPart(Buffer.alloc(90_000 * row.length, row), new ResultBudget());
    const empty = arrayOf(TEXT);
    const columns = [INT, empty, empty, empty].map((type, at) => ({ name: `c${at}`, type }));

    const rows = new RowAssembler(columns).take(read);

    expect([rows.length, rows.at(-1)]).toEqual([90_000, [7, [], [], []]]);
  });

  test("is refused where its lists take more than a part may, whatever is left of its values", () => {
    const list = Buffer.from([0x0a, 2, 0x32, 0]);
    const budget = new ResultBudget(Number.POSITIVE_INFINITY);
    const lists = sized(0x12, sized(0x32, Buffer.alloc((MAX_AT_ONCE / 32) * list.length, list)));

    expect(() => readPart(lists, budget)).toThrow(TOO_LARGE);
    expect(budget.failure?.kind).toBe("byte-budget-refusal");
  });
});

test("500,000 lists of one item are held in 64 MiB", async () => {
  const imports = 'import { readPart, ResultBudget } from "./part-decoder";';
  const body = `
    const sized = (tag, body) => {
      const length = [];
      let left = body.length;
      for (; left > 127; left = Math.floor(left / 128)) length.push((left % 128) | 128);
      return Buffer.concat([Buffer.from([tag, ...length, left]), body]);
    };
    const list = sized(0x0a, sized(0x32, sized(0x0a, Buffer.from([0x20, 1]))));
    const part = sized(0x12, sized(0x32, Buffer.alloc(500_000 * list.length, list)));
    const { values, weight } = readPart(part, new ResultBudget());
    process.stdout.write([values[0].length, values[0][7][0], weight].join());`;
  expect(await inChild(imports, body, 64)).toBe(`500000,true,${500_000 * (16 + 48 + 16) + 16 + 48}`);
}, 40_000);

test("the most structs with a field named by a number that stand at once are read in 160 MiB", async () => {
  const imports = 'import { RowAssembler } from "./rows"; import { MAX_AT_ONCE, weightOf } from "./weight";';
  const body = `
    const struct = { code: "STRUCT", fields: [{ name: "34", type: { code: "INT64" } }] };
    const type = { code: "ARRAY", element: struct };
    const length = Math.floor(MAX_AT_ONCE / (weightOf(["123456"]) + 320)) - 1;
    const values = [Array.from({ length }, (_, at) => [String(at)])];
    const weight = weightOf(values[0]);
    const [[list]] = new RowAssembler([{ name: "v", type }]).take({ values, chunked: false, weight });
    process.stdout.write([length > 200_000, list.length === length, list[7]["34"], list === values[0]].join());`;
  expect(await inChild(imports, body, 160)).toBe("true,true,7,true");
}, 40_000);
