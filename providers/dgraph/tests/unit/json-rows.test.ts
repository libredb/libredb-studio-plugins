/** The elements of an answer's blocks, found in its bytes however they come. */
import { describe, expect, test } from "bun:test";
import { AnswerParser } from "../../src/json-rows";

const EXTENSIONS = '"extensions":{"server_latency":{"total_ns":1},"metrics":{"num_uids":{"_total":2,"name":2}}}';

/** What a parser answers of `text`, given in parts of `size` bytes. */
function parsed(text: string, size = text.length * 4) {
  const bytes = Buffer.from(text);
  const parser = new AnswerParser();
  const elements = [];
  for (let at = 0; at < bytes.length; at += size) elements.push(...parser.take(bytes.subarray(at, at + size)));
  return { parser, elements, short: elements.map(({ block, text: one }) => `${block} ${one}`) };
}

const ANSWER = `{"data":{"a":[{"name":"x"},{"name":"]},{[","n":[1,{"b":"\\"}"}]}],"b":[],"c/d":[{"uid":"0x1"}]},${EXTENSIONS}}`;
const ELEMENTS = ['a {"name":"x"}', 'a {"name":"]},{[","n":[1,{"b":"\\"}"}]}', 'c/d {"uid":"0x1"}'];

test.each([1, 2, 3, 7, 64, 4_096])("each element comes whole with its block in parts of %i bytes", (size) => {
  const { parser, short } = parsed(ANSWER, size);
  expect(short).toEqual(ELEMENTS);
  expect(parser.isWhole).toBe(true);
  expect(parser.failure).toBeUndefined();
  expect(JSON.parse(parser.extensions ?? "")).toHaveProperty("metrics.num_uids.name", 2);
});

test("an answer cut at any byte is not whole, and gives no part of an element", () => {
  for (let end = 0; end < ANSWER.length; end += 1) {
    const { parser, short } = parsed(ANSWER.slice(0, end));
    expect(parser.isWhole).toBe(false);
    expect(ELEMENTS.slice(0, short.length)).toEqual(short);
  }
});

test.each(["data", "errors", "extensions", "__proto__", "@groupby", 'a\\u00e9\\"', "名前"])(
  "a block may be called %s",
  (name) => {
    const { short, parser } = parsed(`{"data":{"${name}":[{"x":1}]}}`, 3);
    expect(short).toEqual([`${JSON.parse(`"${name}"`)} {"x":1}`]);
    expect(parser.failure).toBeUndefined();
  },
);

test.each([1, 5, 1_000])("each group is an element of its block, in parts of %i bytes", (size) => {
  const text = '{"data":{"a":[{"@groupby":[{"age":7,"count":1},{"age":[],"count":2}]}],"b":[{"uid":"0x1"}]}}';
  expect(parsed(text, size).short).toEqual(['a {"age":7,"count":1}', 'a {"age":[],"count":2}', 'b {"uid":"0x1"}']);
});

test("a name that only looks like a group stays a value", () => {
  for (const element of ['{"@groupby":"Ada"}', '{"n":1,"@groupby":[1]}', '{"n":{"@groupby":[{"a":1}]}}']) {
    expect(parsed(`{"data":{"a":[${element}]}}`, 2).short).toEqual([`a ${element}`]);
  }
});

test("each element says its place in the list, and the last one that it is", () => {
  const { elements } = parsed('{"data":{"a":[{},{}],"b":[{}]}}');
  expect(elements.map(({ place, isLast }) => [place, isLast])).toEqual([
    [1, false],
    [2, true],
    [1, true],
  ]);
});

test("the failure of an answer is its text, and no element comes with it", () => {
  for (const size of [1, 1_000]) {
    const { parser, short } = parsed('{"errors":[{"message":"no ]}","extensions":{"code":"E"}}],"data":null}', size);
    expect(short).toEqual([]);
    expect(JSON.parse(parser.failure ?? "")).toEqual([{ message: "no ]}", extensions: { code: "E" } }]);
    expect(parser.isWhole).toBe(true);
  }
});

test("an answer without a block is whole", () => {
  expect(parsed('{"data":{}}\n').parser.isWhole).toBe(true);
});

describe("what Dgraph does not write is refused", () => {
  test.each([
    "<html></html>",
    "[]",
    "null",
    "]",
    '{"data":{"a":{"uid":"0x1"}}}',
    '{"data":{"a":[]}} {',
    '{"data":{"a":[{"@groupby":[{"a":1}],"b":2}]}}',
    '{"data":{"a":[{"@groupby":[{"a":1}]}5]}}',
    '{"data":{"a":[}}',
    '{"data":{"a":1}}',
  ])("%s", (text) => {
    for (const size of [1, 1_000]) expect(() => parsed(text, size)).toThrow("The answer is not one of Dgraph.");
  });

  test.each(['{"data":"<0x1> <name> \\"A\\" ."}', '{"data":null}', '{"status":"ok"}', "{}"])(
    "%s, at its end",
    (text) => {
      const { parser } = parsed(text);
      expect(parser.isWhole).toBe(true);
      expect(parser.hasData).toBe(false);
    },
  );
});

test("what Dgraph says beside the data is left out where it is long, and a failure as long is none of Dgraph's", () => {
  const long = "x".repeat(1_048_577);
  for (const size of [65_536, 4_000_000]) {
    const { parser, elements } = parsed(`{"data":{"a":[{}]},"extensions":{"x":"${long}"}}`, size);
    expect({ isWhole: parser.isWhole, extensions: parser.extensions, rows: elements.length }).toEqual({
      isWhole: true,
      extensions: undefined,
      rows: 1,
    });
    expect(() => parsed(`{"errors":["${long}"]}`, size)).toThrow("not one of Dgraph");
  }
});

test("a name that is no string of JSON is none of Dgraph's", () => {
  expect(() => parsed('{"data":{"a\\x":[]}}')).toThrow("not one of Dgraph");
});

test("a row larger than 16 MiB and one nested deeper than 250 levels are refused as they come", () => {
  const parser = new AnswerParser();
  parser.take(Buffer.from('{"data":{"a":[{"x":"'));
  const part = Buffer.alloc(1_048_576, "x");
  for (let at = 0; at < 15; at += 1) parser.take(part);
  expect(() => parser.take(Buffer.concat([part, part]))).toThrow("One row is larger than 16 MiB");
  const deep = (levels: number) => `{"data":{"a":[${'{"f":'.repeat(levels)}1${"}".repeat(levels)}]}}`;
  expect(parsed(deep(250)).elements).toHaveLength(1);
  expect(() => parsed(deep(251))).toThrow("nested deeper than 250 levels");
});
