/**
 * The package's manifest, libredb-provider.json, read as the SDK's validator reads it, and what Studio's own readers
 * make of its grammar: how a script is cut, and how long a statement's trailing clause takes.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { engineDigests } from "@libredb/provider-sdk/digests";
import {
  compileManifestValidator,
  type EngineDeclaration,
  type GrammarFacts,
  refusalSentence,
} from "@libredb/provider-sdk/manifest";
import { grammarFromFacts, readOperativeKeyword, splitStatements } from "@libredb/provider-sdk/sql";
import record from "../../src/index";
import manifestJson from "../../libredb-provider.json" with { type: "json" };

const [engine] = manifestJson.engines;
if (engine === undefined) throw new Error("the manifest declares no engine");
const grammar = grammarFromFacts(engine.sqlText.grammar as unknown as GrammarFacts);

describe("the manifest", () => {
  test("validates with the SDK's validator for the engine cubrid", () => {
    const schema = readFileSync(Bun.resolveSync("@libredb/provider-sdk/manifest.schema.json", import.meta.dir));
    const verdict = compileManifestValidator(schema).validate(manifestJson);
    expect(verdict.admitted ? [] : verdict.refusals.map(refusalSentence)).toEqual([]);
    expect(manifestJson.engines.map(({ id }) => id)).toEqual(["cubrid"]);
    expect(record.manifest).toEqual(manifestJson as never);
    const { grammarSha256 } = engineDigests(engine as unknown as EngineDeclaration);
    expect(engine.grants.grants.grammarSha256).toBe(grammarSha256 as string);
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

  test("grants each connection field the class it declares, so Studio keeps none of them as a secret", () => {
    const declared = engine.connection.declaredFields.map(({ name, class: of }) => ({ field: name, class: of }));
    expect(declared).toEqual([{ field: "textEncoding", class: "public" }]);
    expect(engine.grants.grants).toMatchObject({ connectionFieldClasses: declared });
  });

  test("offers no parameters, since a value bound as text is compared with a number as a double", () => {
    expect(manifestJson.calls.console.execute.honours).toEqual(["plan"]);
    expect(engine.sqlWriting.placeholder).toBeNull();
  });
});

describe("a script", () => {
  const pieces = (text: string) => splitStatements(text, grammar).map(({ sql }) => sql);

  test("is cut at its semicolons and not in a string, a name or a comment", () => {
    const whole = [
      "SELECT ';' AS [a;b], `c;d`, \"e;f\"",
      "SELECT 'a\\'",
      "SELECT 1 // no; end\n+ 1",
      "SELECT 1 -- no; end\r+ 1",
      "SELECT 1 /* no; /* end */ + 1",
    ];
    expect(pieces(whole.join(";\n"))).toEqual(whole);
    expect(pieces("SELECT 1 AS a#b; SELECT 2")).toEqual(["SELECT 1 AS a#b", "SELECT 2"]);
  });

  test("keeps the body of a function, a procedure and a trigger whole", () => {
    const whole = [
      "CREATE OR REPLACE FUNCTION f(a INT) RETURN INT AS BEGIN IF a = 1 THEN RETURN 2; END IF; RETURN a; END",
      "CREATE PROCEDURE p() AS i INT := 0; BEGIN LOOP i := i + 1; EXIT WHEN i > 3; END LOOP; END",
      "CREATE FUNCTION g(a INT) RETURN INT AS BEGIN RETURN CASE WHEN a = 1 THEN 1 ELSE 2 END; END",
      "CREATE TRIGGER t AFTER INSERT ON c EXECUTE INSERT INTO log VALUES (obj.id)",
      "CREATE FUNCTION j(a INT) RETURN INT AS LANGUAGE JAVA NAME 'J.j(int) return int'",
    ];
    // The end of a body keeps its semicolon.
    const cut = pieces(whole.join(";\n")).map((piece) => piece.replace(/;$/, ""));
    expect(cut).toEqual(whole);
  });

  test("has the word it is asked about behind a comment and a hint", () => {
    const wordOf = (text: string) => readOperativeKeyword(text, grammar)?.keyword;
    expect(wordOf("// clean up\nDELETE FROM kept")).toBe("DELETE");
    expect(wordOf("/*+ RECOMPILE */ DROP TABLE kept")).toBe("DROP");
    expect(wordOf("DELETE /*+ USE_IDX */ FROM kept")).toBe("DELETE");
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

describe("the clause that stands behind a row bound", () => {
  const clauses = grammar.trailingLimitClauses.map(({ source, flags }) => new RegExp(source, flags));

  test("is FOR UPDATE with its names", () => {
    expect(clauses).toHaveLength(1);
    const ends = (text: string) => clauses.some((clause) => clause.test(text));
    for (const text of [" FOR UPDATE", ' for update of a, [b c].d , `e`."f" ']) {
      expect([text, ends(`SELECT 1 FROM t${text}`)]).toEqual([text, true]);
    }
    expect(ends("SELECT 1 FROM t FOR UPDATE OF")).toBe(false);
    // The longest name the server takes has 254 bytes.
    expect(ends(`SELECT 1 FROM t FOR UPDATE OF [${"b".repeat(254)}]`)).toBe(true);
  });

  test("is looked for in less than 50 ms in 256 KB of what costs it the most", () => {
    const size = 256 * 1024;
    const parts = [
      " ",
      "\n",
      " FOR",
      " FOR UPDATE OF a,",
      " FOR UPDATE OF a ",
      " FOR UPDATE OF [",
      " FOR UPDATE OF [].[",
      '"',
      "a.",
      " OF `",
    ];
    for (const part of parts) {
      for (const end of ["", "x", ")", '"x']) {
        const text = `SELECT 1 FROM t${part.repeat(size / part.length)}${end}`;
        const time = bestOfThree(() => {
          // Studio looks for a clause behind a character that is no blank.
          for (const { source, flags } of clauses) new RegExp(String.raw`(?<=\S)${source}`, flags).test(text);
        });
        expect([part, end, time < 50]).toEqual([part, end, true]);
      }
    }
  });
});

describe("the statements no page is written behind", () => {
  const endings = engine.sqlText.paging.unpagedEndings.map(({ source, flags }) => new RegExp(source, flags));
  const unpaged = (text: string) => endings.some((ending) => ending.test(text));

  test("are the ones the server takes no LIMIT behind", () => {
    const whole = [
      "SELECT 1",
      "SELECT 1 + 1 AS two, 'a'",
      "SELECT COUNT(*) FROM t HAVING COUNT(*) > 0",
      "SELECT a FROM t WHERE ROWNUM < 3",
      "SELECT a FROM t WHERE inst_num() < 3",
      "SELECT a FROM t ORDER BY a FOR ORDERBY_NUM() BETWEEN 1 AND 2",
      "SELECT a, COUNT(*) FROM t GROUP BY a HAVING GROUPBY_NUM() < 3",
      "SELECT (SELECT COUNT(*) FROM t) AS a, (SELECT MAX(b) FROM u WHERE c IN (SELECT d FROM v)) AS b",
      "SELECT EXTRACT(YEAR FROM SYSDATE), TRIM(BOTH 'x' FROM 'xax')",
      "SELECT 'a word from here', 1 AS \"from\"",
      "WITH q AS (SELECT a FROM t) SELECT 1",
      "SELECT COUNT(*) FROM (SELECT a FROM t GROUP BY a) q HAVING COUNT(*) > 1",
      "SELECT 1 /* it's from */ + 1",
    ];
    for (const text of whole) expect([text, unpaged(text)]).toEqual([text, true]);
    const paged = [
      "SELECT a FROM t",
      "select a\nfrom\nt",
      "SELECT a, COUNT(*) FROM t GROUP BY a HAVING COUNT(*) > 1",
      "SELECT rownumber, having_it FROM t",
      "SELECT EXTRACT(YEAR FROM d) FROM t WHERE a = 'having'",
      "SELECT a FROM t WHERE b = 'it''s from' AND c IN (SELECT 1)",
      "(SELECT 1) UNION (SELECT a FROM t)",
      "SELECT a -- it's\nFROM t -- that's\nWHERE a > 1",
      "SELECT a /* it's */ FROM t /* that's */ WHERE a > 1",
      "SELECT a // one (\nFROM t // )\nWHERE a > 1",
    ];
    for (const text of paged) expect([text, unpaged(text)]).toEqual([text, false]);
  });

  test("are told in less than 50 ms in 64 KB of what costs it the most", () => {
    for (const part of [
      " ",
      "\n",
      "FROM ",
      "GROUP ",
      "GROUP BY ",
      "GROUP\n\n",
      "HAVING ",
      "FROM HAVING ",
      "ROWNUM",
      "-- ",
      "/*",
    ]) {
      const text = `SELECT ${part.repeat((64 * 1024) / part.length)}x`;
      expect([part, bestOfThree(() => void unpaged(text)) < 50]).toEqual([part, true]);
    }
  });
});

test("a name both servers take only in quotes is completed with them", () => {
  const { quotedWords } = engine.sqlText.completion.formatSegment;
  for (const word of ["order", "rlike", "nocycle", "value", "user"]) expect(quotedWords).toContain(word);
  for (const word of ["name", "status", "id"]) expect(quotedWords).not.toContain(word);
});
