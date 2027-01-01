/** The bound before a parse, and the digits a parse keeps. */
import { describe, expect, test } from "bun:test";
import { objectOf, objectsOf, parseAnswer } from "../../src/answer";
import { propertiesOf } from "../../src/properties";
import { cellOf, figureOf, timeOf } from "../../src/values";

describe("what a parse may cost", () => {
  test("a million parts and 32 levels are parsed, and one more is not", () => {
    expect(parseAnswer(`[${"0,".repeat(999_999)}0]`)).toHaveLength(1_000_000);
    expect(() => parseAnswer(`[${"0,".repeat(1_000_000)}0]`, " Less.")).toThrow(
      "The answer holds more than 1,000,000 values, the most one request may take. Less.",
    );
    expect(parseAnswer(`${"[".repeat(32)}${"]".repeat(32)}`)).toBeArray();
    expect(() => parseAnswer("[".repeat(33), " Less.")).toThrow(
      "The answer nests deeper than 32 levels, which no answer of the broker does.",
    );
  });

  test("a message counts for nothing, whatever stands in it", () => {
    const a = '"[{,\\'.repeat(300_000);
    expect(parseAnswer(JSON.stringify({ a }))).toEqual({ a });
  });
});

test.each([
  ["9007199254740993", "9007199254740993"],
  ["-9007199254740993", "-9007199254740993"],
  ["9223372036854775807", "9223372036854775807"],
  ["9007199254740991", 9007199254740991],
  ["0.1", 0.1],
  ['"9007199254740993"', "9007199254740993"],
  ["null", undefined],
])("the value %s is the cell %p", (written, cell) => {
  expect(cellOf(objectOf(parseAnswer(`{"a":${written}}`)).a)).toBe(cell);
});

test.each(["<html></html>", "", '{"a":1', "nothing", '{"a":NaN}'])("%j is no answer of the broker", (text) => {
  expect(() => parseAnswer(text)).toThrow("The answer is not one of the broker's bridge.");
});

test("a number is no object, also where its digits are kept", () => {
  for (const none of [parseAnswer("9007199254740993"), [], null, "x", undefined])
    expect(() => objectOf(none)).toThrow();
  for (const none of [{}, "x", [1], [null]]) expect(() => objectsOf(none)).toThrow();
});

test.each([
  ["12", 12],
  ["-1", -1],
  ["1234567890123456", "1234567890123456"],
  ["1.5", "1.5"],
  ["", ""],
  [7, 7],
])("the figure %p of a list is %p", (value, figure) => {
  expect(figureOf(value)).toBe(figure);
});

test.each([
  [0, undefined],
  [-1, "1969-12-31T23:59:59.999Z"],
  [8_640_000_000_000_001, 8_640_000_000_000_001],
  ["2027-01-01T13:00:00Z", "2027-01-01T13:00:00.000Z"],
  ["2027-01-01T22:00:00+09:00", "2027-01-01T13:00:00.000Z"],
  ["1970-01-01T00:00:00.000Z", undefined],
  ["1970-01-01T09:00:00+09:00", undefined],
  ["2027-99-99T00:00:00Z", "2027-99-99T00:00:00Z"],
  ["soon 1", "soon 1"],
  [null, undefined],
])("the time %p is %p", (value, time) => {
  expect(timeOf(value)).toBe(time);
});

describe("the properties of a message", () => {
  test("are one text in the order of their names, each as it came", () => {
    const message = parseAnswer(
      '{"StringProperties":{"b":"x","__proto__":"y","10":"ten","9":"nine"},"LongProperties":{"big":9223372036854775807},"BooleanProperties":{},"ByteProperties":null,"DoubleProperties":{"nan":null,"a":0.1}}',
    );
    expect(propertiesOf(objectOf(message))).toBe(
      '{"10":"ten","9":"nine","__proto__":"y","a":0.1,"b":"x","big":"9223372036854775807","nan":null}',
    );
  });
  test("are absent where there is none but those with a column of their own", () => {
    expect(propertiesOf({ StringProperties: { JMSType: "a" } }, new Set(["JMSType"]))).toBeUndefined();
    expect(propertiesOf({})).toBeUndefined();
    expect(() => propertiesOf({ IntProperties: [1] })).toThrow("not one of the broker's bridge");
  });
});
