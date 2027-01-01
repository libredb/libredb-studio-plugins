/** A term of an answer as the cell of the table, and the type of a column. */
import { describe, expect, test } from "bun:test";
import { cellOfText, columnType, numberOf, typeOf, valueOf } from "../../src/terms";
import { text, typed, uri } from "../helpers/answers";

const LONG = `1.${"0".repeat(600)}`;

describe("a number", () => {
  test.each([
    ["42", 42],
    ["+42", 42],
    ["007", 7],
    ["-7", -7],
    ["-0", 0],
    ["1.50", 1.5],
    [".5", 0.5],
    ["5.", 5],
    ["1.5E3", 1500],
    ["1500.0e0", 1500],
    ["0.1", 0.1],
    ["9007199254740992", 9_007_199_254_740_992],
    ["1e21", 1e21],
  ])("%s is the number", (written, number) => {
    expect(numberOf(written)).toBe(number);
  });

  test.each([
    "9007199254740993",
    "9223372036854775807",
    "3.14159265358979323846264338327950288",
    "0.10000000149011611938",
    "INF",
    "-INF",
    "NaN",
    "abc",
    "",
    ".",
    "1e999",
    "1e-999",
    "0x10",
    " 42",
    "1_000",
    LONG,
  ])("%s stays the text, since the number would be another", (written) => {
    expect(numberOf(written)).toBe(written);
  });
});

describe("a term", () => {
  test.each([
    [uri("http://example.org/a"), "http://example.org/a", "IRI"],
    [{ type: "bnode", value: "b0" }, "_:b0", "blank node"],
    [text(""), "", "string"],
    [text("42"), "42", "string"],
    [typed("typed", "string"), "typed", "string"],
    [{ ...text("Hallo"), "xml:lang": "de" }, "Hallo", "string"],
    [{ type: "typed-literal", value: "1", datatype: "http://www.w3.org/2001/XMLSchema#int" }, 1, "int"],
    [typed("true", "boolean"), true, "boolean"],
    [typed("1", "boolean"), true, "boolean"],
    [typed("0", "boolean"), false, "boolean"],
    [typed("yes", "boolean"), "yes", "boolean"],
    [typed("7", "unsignedByte"), 7, "unsignedByte"],
    [typed("2026", "gYear"), "2026", "gYear"],
    [typed("2026-02-28", "date"), "2026-02-28", "date"],
    [
      { ...text("POINT(1 2)"), datatype: "http://www.opengis.net/ont/geosparql#wktLiteral" },
      "POINT(1 2)",
      "wktLiteral",
    ],
    [{ ...text("5"), datatype: "http://example.org/types/metre" }, "5", "metre"],
    [{ ...text("5"), datatype: "urn:x" }, "5", "urn:x"],
  ])("%j", (term, cell, type) => {
    expect(valueOf(term)).toBe(cell);
    expect(typeOf(term)).toBe(type);
  });

  test("that states a triple is written as N-Triples writes one", () => {
    const inner = {
      type: "triple",
      value: { subject: uri("http://example.org/a b"), predicate: uri("http://example.org/p"), object: text('a"\n\\') },
    };
    const outer = { type: "triple", value: { ...inner.value, subject: { type: "bnode", value: "x" }, object: inner } };
    const words = { ...text("Hi"), "xml:lang": "en", "its:dir": "ltr" };
    expect(valueOf(outer)).toBe(
      '<<( _:x <http://example.org/p> <<( <http://example.org/a\\u0020b> <http://example.org/p> "a\\"\\n\\\\" )>> )>>',
    );
    expect(typeOf(outer)).toBe("triple");
    expect(valueOf({ ...inner, value: { ...inner.value, object: words } })).toContain('"Hi"@en--ltr )>>');
    expect(valueOf({ ...inner, value: { ...inner.value, object: typed("1", "int") } })).toContain(
      '"1"^^<http://www.w3.org/2001/XMLSchema#int> )>>',
    );
  });

  test("that nests deeper than 8 levels is refused", () => {
    let term: object = uri("http://example.org/o");
    const nest = () => {
      term = { type: "triple", value: { subject: uri("urn:s"), predicate: uri("urn:p"), object: term } };
    };
    for (let level = 0; level < 8; level += 1) nest();
    expect(valueOf(term)).toStartWith("<<( <urn:s> <urn:p> <<( ");
    nest();
    expect(() => valueOf(term)).toThrow("A triple nests deeper than 8 levels, the most this provider reads.");
  });

  test.each([
    [null],
    ["x"],
    [[]],
    [{}],
    [{ type: "uri" }],
    [{ type: "other", value: "x" }],
    [{ type: "triple", value: "x" }],
    [{ type: "triple", value: { subject: 1, predicate: uri("urn:p"), object: uri("urn:o") } }],
    [{ type: "triple", value: { subject: { type: "uri" }, predicate: uri("urn:p"), object: uri("urn:o") } }],
  ])("%j is none of the protocol", (term) => {
    expect(() => valueOf(term)).toThrow("The address does not answer in the SPARQL protocol.");
  });
});

test("the type of a column is that of all its first values", () => {
  expect(columnType(["integer", "integer"])).toBe("integer");
  expect(columnType(["integer", undefined, "integer"])).toBe("integer");
  expect(columnType(["integer", "IRI"])).toBe("mixed");
  expect(columnType([undefined])).toBe("string");
  expect(columnType([])).toBe("string");
});

test("a text of a triple is the cell its type makes of it", () => {
  expect(cellOfText("42", "http://www.w3.org/2001/XMLSchema#integer")).toBe(42);
  expect(cellOfText("42", undefined)).toBe("42");
});
