/** What five servers sent, word by word: one answer with values of each kind, an ASK, and refusals of broken queries. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { answerOfAsk, bindingsParser } from "../../src/json-rows";
import { refusalOf } from "../../src/refusals";
import { partsOf, readAll } from "../helpers/answers";

interface Captured {
  readonly query: string;
  readonly status: number;
  readonly type: string;
  readonly text: string;
}
const captured = (server: string): { readonly refused: readonly Captured[]; readonly answers: readonly Captured[] } =>
  JSON.parse(readFileSync(path.join(import.meta.dir, `../fixtures/${server}-answers.json`), "utf8"));

const SERVERS = ["fuseki", "oxigraph", "qlever", "rdf4j", "virtuoso"];

test.each(SERVERS)("the values of %s are read alike", async (server) => {
  const [values, ask] = captured(server).answers as readonly [Captured, Captured];
  for (const size of [7, 100_000]) {
    const { columns, rows, error } = await readAll(bindingsParser(), partsOf(values.text, size));
    expect(error).toBeUndefined();
    expect(columns.map(({ name }) => name)).toEqual(["a", "b", "c", "d"]);
    expect(rows).toEqual([
      ["http://example.org/a", 1, 1.5, 'a\tb "c" \\d\n'],
      ["http://example.org/b", "9007199254740993", 2.5, "caf\u00e9"],
      [null, true, "2027-01-01", ""],
    ]);
  }
  expect(answerOfAsk(ask.text)).toBeTrue();
});

test.each(SERVERS)("the refusals of %s keep the reason and leave the query out", (server) => {
  const { refused } = captured(server);
  expect(refused.length).toBeGreaterThan(20);
  for (const { query, status, type, text } of refused) {
    const { kind, message } = refusalOf({ status, contentType: type, text }, { secretForms: [] });
    expect(kind).toBe(status === 400 ? "query" : "database");
    expect(message.length).toBeGreaterThan(15);
    expect(message).not.toContain("gave no reason");
    expect(message).not.toMatch(/"exception"|^(?:Parse error|MALFORMED|SPARQL query:)/);
    // Fuseki's reason for a name that is given twice quotes the query itself.
    if (!message.includes("Duplicate variable")) expect(message).not.toContain(query);
  }
});
