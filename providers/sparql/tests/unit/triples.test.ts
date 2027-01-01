/** The lines of a CONSTRUCT as each server writes them, and an answer that breaks off. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { brokeOff, type SparqlError } from "../../src/errors";
import { triplesParser } from "../../src/triples";
import { partsOf, readAll } from "../helpers/answers";

const FIXTURES = path.join(import.meta.dir, "..", "fixtures");
const capture = (server: string) => readFileSync(path.join(FIXTURES, `${server}-construct.nt`));
const read = (body: string | Buffer, size = 1_000) => readAll(triplesParser(), partsOf(body, size));
const XSD = "http://www.w3.org/2001/XMLSchema#";

test.each(["fuseki", "rdf4j", "oxigraph", "virtuoso", "qlever"])("%s: the same values", async (server) => {
  const { columns, rows, error } = await read(capture(server));
  expect(error).toBeUndefined();
  expect(columns.map(({ name }) => name)).toEqual(["subject", "predicate", "object", "type"]);
  const objects = new Map(
    rows.map(([subject, predicate, object, type]) => {
      expect(subject).toBe("http://example.org/odd/1");
      return [String(predicate).replace(/^.*#/, ""), [object, type]];
    }),
  );
  expect(rows.length).toBe(
    readFileSync(path.join(FIXTURES, `${server}-construct.nt`), "utf8")
      .trim()
      .split("\n").length,
  );
  expect(objects.get("type")).toEqual(["http://example.org/ns#Odd", null]);
  expect(objects.get("iri_uni")).toEqual(["http://example.org/caf\u00e9/\u0130", null]);
  expect(objects.get("plain")).toEqual(["plain", null]);
  expect(objects.get("string")?.[0]).toBe("typed");
  expect(objects.get("string")?.[1]).toBeNull();
  expect(objects.get("empty")).toEqual(["", null]);
  expect(objects.get("lines")).toEqual(["a\nb\r\nc\td", null]);
  expect(objects.get("quotes")).toEqual([`he said "hi" \\ and 'bye'`, null]);
  expect(objects.get("unicode")?.[0]).toBe("Istanbul \u0130 \u{1F600} \u2028 \u00e9");
  expect(objects.get("dec")).toEqual([1.5, `${XSD}decimal`]);
  expect(objects.get("double")?.[0]).toBe(1_500);
  expect(objects.get("bool")).toEqual([true, `${XSD}boolean`]);
  expect(objects.get("intbig")?.[0]).toBe("9007199254740993");
  expect(String(objects.get("lang")?.[1]).toLowerCase()).toBe("@de-ch");
  expect(String(objects.get("blank")?.[0])).toStartWith("_:");
  expect(objects.get("own")?.[1]).toBe("http://www.opengis.net/ont/geosparql#wktLiteral");
});

test("cut at every byte it gives the same rows", async () => {
  const body =
    '<urn:\u00e9> <urn:p> "\u{1F600}\\u00E9" .\r\n_:a\t<urn:p>\t"x . y"@en--ltr .\n\n# a comment\n<urn:s> <urn:p> _:b.1 .';
  const bytes = Buffer.from(body);
  const expected = [
    ["urn:\u00e9", "urn:p", "\u{1F600}\u00e9", null],
    ["_:a", "urn:p", "x . y", "@en--ltr"],
    ["urn:s", "urn:p", "_:b.1", null],
  ];
  for (let at = 0; at <= bytes.length; at += 1) {
    const { rows, error } = await readAll(triplesParser(), [bytes.subarray(0, at), bytes.subarray(at)]);
    expect({ rows, error }).toEqual({ rows: expected, error: undefined });
  }
});

test.each(["", "# Empty NT\n", 'VERSION "1.2"\n\n'])("%j holds no triple", async (body) => {
  const { columns, rows, error } = await read(body);
  expect({ columns: columns.length, rows, error }).toEqual({ columns: 4, rows: [], error: undefined });
});

test("a triple in the place of the object is kept as it is written", async () => {
  const { rows } = await read('<urn:s> <urn:p> <<( <urn:a> <urn:b> "c . d" )>> .\n');
  expect(rows).toEqual([["urn:s", "urn:p", '<<( <urn:a> <urn:b> "c . d" )>>', null]]);
});

describe("a line that is no triple", () => {
  const LINE = '<urn:s> <urn:p> "x" .\n';
  test.each([
    ["words", `${LINE}${LINE}The port 1 is not allowed\nhere`, 2, "The port 1 is not allowed\nhere"],
    ["words alone", "The port 1 is not allowed", 0, "The port 1 is not allowed"],
    ["a comment with two hashes", `${LINE}##  Query cancelled ##\n`, 1, "Query cancelled"],
    ["a quad", `${LINE}<urn:s> <urn:p> "x" <urn:g> .\n`, 1, "<urn:s>"],
    ["an escape that is none", `${LINE}<urn:s> <urn:p> "\\x" .\n`, 1, "<urn:s>"],
    ["an address with such an escape", `${LINE}<urn:\\x> <urn:p> "x" .\n`, 1, "<urn:\\x>"],
    ["a literal for a subject", `${LINE}"x" <urn:p> "x" .\n`, 1, '"x" <urn:p>'],
  ])("%s ends the answer with the server's words", async (_, body, whole, said) => {
    for (const size of [1, 1_000]) {
      const { rows, error } = await read(body, size);
      expect(rows.length).toBe(whole);
      expect((error as SparqlError).kind).toBe("database");
      expect((error as SparqlError).message).toStartWith("The server broke off its answer: ");
      expect((error as SparqlError).message).toContain(said);
    }
  });

  test("is the end of the answer and none of its words where the line itself is cut", async () => {
    for (const cut of ['<urn:s> <urn:p> "x', '<urn:s> <urn:p> "x"', "<urn:s", "_:a <urn:p> <urn:"]) {
      const { rows, error } = await read(`${LINE}${cut}`);
      expect(rows.length).toBe(1);
      expect((error as Error).message).toStartWith("The server broke off its answer before its end.");
    }
  });

  test("is not read as a whole one where the connection ended in it", async () => {
    const cut = [Buffer.from(`${LINE}<urn:s> <urn:p> _:b.`)];
    const { rows, error } = await readAll(triplesParser(), cut, undefined, brokeOff());
    expect(rows).toEqual([["urn:s", "urn:p", "x", null]]);
    expect((error as Error).message).toStartWith("The server broke off its answer before its end.");
  });

  test("is told by the server's words where the connection ended behind them", async () => {
    const { error } = await readAll(triplesParser(), [Buffer.from(`${LINE}Stopped: too many`)], undefined, brokeOff());
    expect((error as Error).message).toBe("The server broke off its answer: Stopped: too many");
  });

  test("is an answer of another kind where it is a page or JSON from its beginning", async () => {
    for (const body of ["<!DOCTYPE html>\n<html>", "<html><body>x</body></html>", '{"head":{},"boolean":true}']) {
      const { error } = await read(body);
      expect((error as SparqlError).message).toStartWith("The address does not answer in the SPARQL protocol.");
    }
  });
});

test("a long text keeps each of its signs, with and without escapes", async () => {
  const written = "a\\u00E9\\U0001F600\\n\\\\b";
  const { rows } = await read(`<urn:s> <urn:p> "${written.repeat(5_000)}" .\n`, 60_000);
  expect(rows[0]?.[2] === "a\u00e9\u{1F600}\n\\b".repeat(5_000)).toBeTrue();
});

test("a line over 16 MiB is refused", async () => {
  const part = Buffer.alloc(1_048_576, 120);
  const { error } = await readAll(triplesParser(), [
    Buffer.from('<urn:s> <urn:p> "'),
    ...Array.from({ length: 17 }, () => part),
  ]);
  expect((error as Error).message).toBe("One row is larger than 16 MiB, the most this provider reads.");
});

test("the document names the CONSTRUCT columns this reader builds", () => {
  // The columns are fixed above; docs/sparql.md must list the same names, not an older spelling.
  const columns = ["subject", "predicate", "object", "type"];
  const docs = readFileSync(path.join(import.meta.dir, "..", "..", "docs", "sparql.md"), "utf8");
  const row = docs.split("\n").find((line) => line.includes("`CONSTRUCT`") && line.includes("|"));
  expect(row).toBeDefined();
  for (const name of columns) expect(row).toContain(`\`${name}\``);
  expect(row).not.toContain("`datatype`");
});
