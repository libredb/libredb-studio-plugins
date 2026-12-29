/** What a document, an id and a filter may hold, by what the server keeps of them. */
import { describe, expect, test } from "bun:test";
import { type JsonObject, parseLiteral } from "../../src/answer";
import { idOf, inexactIn, refusesDeleteFilter, refusesIds, refusesValue, valueAt } from "../../src/documents-form";

const value = (text: string) => parseLiteral(text);

describe("a whole number", () => {
  test.each(["0", "7", "-7", "18446744073709551615", "-9223372036854775808", "9007199254740993"])(
    "%s is kept, and is an id",
    (literal) => {
      expect(refusesValue(value(literal))).toBeUndefined();
      expect(idOf(value(literal))).toBe(literal);
    },
  );

  test.each(["18446744073709551616", "-9223372036854775809", "9".repeat(400)])("%s is past the range", (literal) => {
    expect(refusesValue(value(`{"a":[${literal}]}`))).toBe(
      `Whole numbers are kept from -2^63 to 2^64-1. Write ${literal.slice(0, 40)} as a text.`,
    );
    expect(idOf(value(literal))).toBeUndefined();
  });

  test.each(["1e20", "1.0", "-0", "-0.0", "1.5", "1E3"])("%s is a fraction, which is kept and no id", (literal) => {
    expect(refusesValue(value(literal))).toBeUndefined();
    expect(idOf(value(literal))).toBeUndefined();
  });

  test("past a double's largest is no number at all", () => {
    expect(refusesValue(value("1e400"))).toBe("The number 1e400 is larger than a number may be.");
  });
});

test("a text is an id by its letters, and half a character is no text", () => {
  for (const id of ["a", "007", "-0", "a_b-C", "x".repeat(511)]) expect(idOf(id)).toBe(id);
  for (const none of ["", "a b", "a.b", "\u00e9", "a\n", "x".repeat(512), null, true, [], {}]) {
    expect(idOf(none)).toBeUndefined();
  }
  expect(refusesValue("a\ud83d\ude00")).toBeUndefined();
  for (const half of [value('"\\ud800"'), value('{"\\ud800":1}'), value('[{"a":"\\udc00"}]')]) {
    expect(refusesValue(half)).toContain("half of a surrogate pair");
  }
  expect(refusesValue(value('{"a":null,"b":true,"c":[1.10]}'))).toBeUndefined();
});

test("a dotted name leads into an object, unless the document holds it as it is", () => {
  const document = value('{"a.b":1,"c":{"d":{"e":"x"},"d.e":"y"},"n":null}') as JsonObject;
  expect(idOf(valueAt(document, "a.b"))).toBe("1");
  expect(valueAt(document, "c.d.e")).toBe("y");
  expect(valueAt({ c: { d: { e: "x" } } }, "c.d.e")).toBe("x");
  expect(valueAt(document, "n.x")).toBeUndefined();
  expect(valueAt(document, "toString")).toBeUndefined();
});

describe("the ids of documents to write", () => {
  const refuse = (text: string, key = "id") => refusesIds(value(text) as JsonObject[], key);

  test("are there, are ids and are each one document's", () => {
    expect(refuse('[{"id":1},{"id":"a"}]')).toBeUndefined();
    expect(refuse('[{"id":1},{"x":1}]')).toBe("Document 2 has no id, the primary key of this index.");
    expect(refuse('[{"id":1.0}]')).toStartWith("Document 1 has a id that is no id");
    expect(refuse('[{"id":7},{"id":"7"}]')).toBe("documents holds the id 7 twice. Name each document once.");
    expect(refuse('[{"a":{"b":1}},{"a.b":1}]', "a.b")).toContain("the id 1 twice");
  });
});

describe("a filter", () => {
  const near = (digits: string) => `A filter compares numbers as doubles, so numbers near ${digits} match as well.`;

  test("is said to be inexact for a number a double cannot tell from the next, wherever it stands", () => {
    expect(inexactIn("a = 9007199254740993")).toBe(near("9007199254740993"));
    expect(inexactIn(["a = 1", ["b = 1", "c = -18446744073709551615"]])).toBe(near("18446744073709551615"));
    for (const plain of ["a = 9007199254740991", "a = 0000000000000000000001", undefined, ["a = 1"]]) {
      expect(inexactIn(plain)).toBeUndefined();
    }
  });

  test("deletes only by a condition, and by no inexact one", () => {
    for (const good of ["a = 1", ["a = 1"], [["a = 1", "b = 2"], "c = 3"]]) {
      expect(refusesDeleteFilter(good)).toBeUndefined();
    }
    for (const none of ["", "  ", [], [[]], [""], ["a = 1", []], ["a = 1", [" "]], null, 5, {}, ["a = 1", 5]]) {
      expect(refusesDeleteFilter(none)).toBe("delete needs ids, or a filter that names a condition.");
    }
    expect(refusesDeleteFilter("a = 9007199254740993")).toBe(`${near("9007199254740993")} Name the documents in ids.`);
  });
});
