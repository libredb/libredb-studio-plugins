import { describe, expect, test } from "bun:test";
import { parseDefinition } from "../../src/definitions";

const fields = (text: string) => Object.fromEntries(parseDefinition(text)?.fields ?? []);

describe("a definition", () => {
  test("has its number, its names and what stands behind each word", () => {
    const text =
      "( 2.5.6.6 NAME 'person' DESC 'RFC2256: a person' SUP top STRUCTURAL MUST ( sn $ cn ) MAY ( userPassword $ telephoneNumber ) )";
    expect(parseDefinition(text)).toMatchObject({ number: "2.5.6.6", names: ["person"] });
    expect(fields(text)).toEqual({
      NAME: ["person"],
      DESC: ["RFC2256: a person"],
      SUP: ["top"],
      STRUCTURAL: [],
      MUST: ["sn", "cn"],
      MAY: ["userPassword", "telephoneNumber"],
    });
  });

  // Each form was seen at one of the servers the package was measured with.
  test.each([
    [
      "a list that opens without a blank",
      "( 1.2 NAME ('a' 'b' 'c') MUST (x$y) )",
      { NAME: ["a", "b", "c"], MUST: ["x", "y"] },
    ],
    [
      "a syntax in quotation marks",
      "( 1.2 NAME 'a' SYNTAX '1.3.6' SINGLE-VALUE )",
      { SYNTAX: ["1.3.6"], "SINGLE-VALUE": [] },
    ],
    ["a length behind a syntax", "( 1.2 NAME 'a' SYNTAX 1.3.6{256} )", { SYNTAX: ["1.3.6{256}"] }],
    [
      "a word in the place of a number",
      "( nsX-oid NAME 'a' X-ORIGIN ( 'one' 'two' ) )",
      { "X-ORIGIN": ["one", "two"] },
    ],
    ["an escaped quotation mark", "( 1.2 DESC 'the client\\27s \\5c' )", { DESC: ["the client's \\"] }],
    ["an empty text", "( 1.2 DESC '' OBSOLETE )", { DESC: [""], OBSOLETE: [] }],
    ["line breaks", "( 1.2\n\tNAME 'a'\n  SUP top )\n", { NAME: ["a"], SUP: ["top"] }],
  ])("is read with %s", (_, text, expected) => {
    expect(fields(text)).toMatchObject(expected);
  });

  test.each([
    "",
    "person",
    "( )",
    "( 1.2 NAME 'a'",
    "( 1.2 NAME 'a )",
    "( 1.2 MUST ( a $ b )",
    "( 1.2 MUST ( ( a ) ) )",
    "1.2 NAME 'a' )",
    "( 1.2 'x' )x",
  ])("%j is none", (text) => {
    expect(parseDefinition(text)).toBeUndefined();
  });

  test("64 KB of any part are read in a moment", () => {
    for (const part of ["( ", "'", "' ", "a ", "$", " ", "'a' ", "\\27", "NAME 'a' "]) {
      const started = performance.now();
      parseDefinition(`( 1.2 DESC ${part.repeat(65_536 / part.length)} )`);
      expect(performance.now() - started).toBeLessThan(500);
    }
  });
});
