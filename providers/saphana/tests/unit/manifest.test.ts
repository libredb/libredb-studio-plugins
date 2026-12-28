/**
 * The package's manifest, libredb-provider.json, read as the SDK's validator reads it, and what Studio's own readers
 * make of its grammar: how a script is cut, and how long a statement's trailing clauses take.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { compileManifestValidator, type GrammarFacts, refusalSentence } from "@libredb/provider-sdk/manifest";
import { grammarFromFacts, readOperativeKeyword, splitStatements } from "@libredb/provider-sdk/sql";
import manifestJson from "../../libredb-provider.json" with { type: "json" };
import record from "../../src/index";

const [engine] = manifestJson.engines;
if (engine === undefined) throw new Error("the manifest declares no engine");
const grammar = grammarFromFacts(engine.sqlText.grammar as unknown as GrammarFacts);

describe("the manifest", () => {
  test("validates with the SDK's validator for the engine saphana, and is the record's", () => {
    const schema = readFileSync(Bun.resolveSync("@libredb/provider-sdk/manifest.schema.json", import.meta.dir));
    const verdict = compileManifestValidator(schema).validate(manifestJson);
    expect(verdict.admitted ? [] : verdict.refusals.map(refusalSentence)).toEqual([]);
    expect(manifestJson.engines.map(({ id }) => id)).toEqual(["saphana"]);
    expect(record.manifest).toEqual(manifestJson as unknown as typeof record.manifest);
  });

  test("exposes nothing to agents or MCP, and writes through the gate alone", () => {
    expect(engine.mcp).toEqual({ metadataReadChangesState: false, agentCredentialRequired: false });
    const gated = { reach: "gated", gate: { module: "src/read-only.ts", symbol: "refuseWrite" } };
    expect(engine.safeguards.writePaths).toEqual({
      editor: gated,
      objectEdit: { reach: "absent" },
      maintenance: { reach: "absent" },
      transaction: gated,
    });
  });
});

describe("a script", () => {
  const pieces = (text: string) => splitStatements(text, grammar).map(({ sql }) => sql);

  test("is cut at its semicolons, and a block without IF, WHILE and FOR stays whole", () => {
    const whole = [
      "SELECT ';' FROM DUMMY",
      "DO BEGIN DECLARE X INTEGER; X = 1; BEGIN X = 2; END; END",
      "CREATE OR REPLACE PROCEDURE P AS BEGIN SELECT 1 FROM DUMMY; SELECT CASE WHEN 1 = 1 THEN 1 END FROM DUMMY; END",
      "CREATE TRIGGER T BEFORE INSERT ON A FOR EACH ROW BEGIN DECLARE X INTEGER; X = 1; END",
    ];
    expect(pieces(whole.join(";\n"))).toEqual(whole);
  });

  test("has the word it is asked about behind a comment that starts with /*+, a box drawn in one too", () => {
    const wordOf = (text: string) => readOperativeKeyword(text, grammar)?.keyword;
    expect(wordOf("/*+++ clean up +++*/ DELETE FROM KEPT")).toBe("DELETE");
    expect(wordOf("/*+-----------+\n  | clean up  |\n  +-----------+*/ DELETE FROM KEPT")).toBe("DELETE");
    expect(wordOf("/*+*/ DROP TABLE KEPT")).toBe("DROP");
    expect(wordOf("DELETE /*+ x */ FROM KEPT")).toBe("DELETE");
  });

  test("cuts a block at its first END IF, END WHILE or END FOR, so its first piece has no end", () => {
    for (const [word, head] of [
      ["IF", "IF 1 = 1 THEN"],
      ["WHILE", "WHILE 1 = 0 DO"],
      ["FOR", "FOR I IN 1 .. 2 DO"],
    ]) {
      const [first] = pieces(`DO BEGIN DECLARE X INTEGER; ${head} X = 1; END ${word}; X = 2; END`);
      expect(first).toBe(`DO BEGIN DECLARE X INTEGER; ${head} X = 1; END ${word}`);
    }
  });
});

/** The shortest of three runs, since a busy machine can stop any one of them. */
function bestOfThree(work: () => void): number {
  const times = Array.from({ length: 3 }, () => {
    const started = performance.now();
    work();
    return performance.now() - started;
  });
  return Math.min(...times);
}

test("the seven trailing clauses take less than 50 ms together on 64 KB of what costs them the most", () => {
  // Studio looks for a clause behind a character that is no blank.
  const clauses = grammar.trailingLimitClauses.map(
    ({ source, flags }) => new RegExp(String.raw`(?<=\S)${source}`, flags),
  );
  expect(clauses).toHaveLength(7);
  const size = 64 * 1024;
  const parts = [
    " ",
    "\n",
    " WITH",
    " WITH HINT(",
    " WITH HINT (()",
    "()",
    " FOR UPDATE OF A,",
    " FOR UPDATE OF A ",
    " FOR ",
    " WITH COLLATION A",
    " TOTAL ",
    " FOR JSON (",
  ];
  for (const part of parts) {
    for (const end of ["", "x", ")", ")x"]) {
      const text = `SELECT 1 FROM T${part.repeat(size / part.length)}${end}`;
      const time = bestOfThree(() => {
        for (const clause of clauses) clause.test(text);
      });
      expect([part, end, time < 50]).toEqual([part, end, true]);
    }
  }
});
