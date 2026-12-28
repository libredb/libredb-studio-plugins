/** What read-only mode sends: only what the reader can tell is a read, whatever the server's lexer. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ProviderManifest } from "@libredb/provider-sdk/manifest";
import {
  compileConfirmForms,
  formOperates,
  grammarFromFacts,
  hasConfirmCodeForm,
  type SqlGrammar,
} from "@libredb/provider-sdk/sql";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { leavesSessionAsItWas, refuseWrite } from "../../src/read-only";
import { HARMLESS_FUNCTIONS } from "../helpers/harmless-functions";
import { READS, REFUSED } from "../helpers/read-only-forms";

describe("the read-only gate", () => {
  test.each(READS.map((statement) => ({ statement })))("lets $statement through", ({ statement }) => {
    expect(refuseWrite(statement)).toBeUndefined();
  });

  test.each(REFUSED.map(([why, statement]) => ({ why, statement })))("refuses $why: $statement", ({ statement }) => {
    expect(refuseWrite(statement)).toBe("This statement is not one Studio can tell is a read.");
    expect(leavesSessionAsItWas(statement)).toBe(false);
  });

  test("a write word is refused in every place of a statement, and never in a string, a name or a comment", () => {
    for (const word of ["INSERT", "INTO", "UPSERT", "UPDATE", "DELETE", "MERGE", "OVERWRITE", "DIRECTORY"]) {
      for (const written of [word, word.toLowerCase()]) {
        for (const place of [
          `FROM t ${written} x`,
          `SELECT 1.${written} x`,
          `SELECT 'a'${written} x`,
          `SELECT (${written})`,
        ]) {
          expect({ place, refused: refuseWrite(place) !== undefined }).toEqual({ place, refused: true });
        }
        for (const place of [`SELECT '${written}'`, `SELECT \`${written}\``, `SELECT 1 /* ${written} */`]) {
          expect({ place, refused: refuseWrite(place) !== undefined }).toEqual({ place, refused: false });
        }
      }
    }
  });

  test("a second semicolon is a second statement, however empty", () => {
    expect(refuseWrite("SELECT 1;;")).toBeDefined();
  });

  test("USE is a read that changes its session, so the session is not used again", () => {
    expect(leavesSessionAsItWas("USE shop")).toBe(false);
    expect(leavesSessionAsItWas("SELECT 1")).toBe(true);
  });

  test("a text of 1 MiB is read in one pass, whatever it is made of", () => {
    const parts = ["(", "a ", "'a' ", "/* a */ ", "-- a\n", "1.5 ", "/*+ a */ ", "`a` ", "/", "* ", "-- + a\n"];
    const started = performance.now();
    for (const part of parts) refuseWrite(`SELECT ${part.repeat(Math.floor(1_048_576 / part.length))}`);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

/** Every function `SHOW FUNCTIONS` listed on a server. */
const listed = (server: string): string[] =>
  readFileSync(join(import.meta.dir, "..", "fixtures", server, "functions.txt"), "utf8")
    .trimEnd()
    .split("\n");
const LISTS = { "hive-4.2.1": 488, "kyuubi-1.13.0": 444, "impala-4.5.3": 361 };
const XPATHS = [
  "xpath",
  "xpath_boolean",
  "xpath_double",
  "xpath_float",
  "xpath_int",
  "xpath_long",
  "xpath_number",
  "xpath_short",
  "xpath_string",
];
/** What each server has that runs code, compiles a text, reads a file or a host, or starts other work. */
const REACHING = {
  "hive-4.2.1": [
    ...[
      "get_llap_splits",
      "get_splits",
      "get_sql_schema",
      "in_file",
      "java_method",
      "matchpath",
      "reflect",
      "reflect2",
    ],
    ...XPATHS,
  ],
  "kyuubi-1.13.0": ["java_method", "reflect", ...XPATHS],
  "impala-4.5.3": ["ai_generate_text", "ai_generate_text_default"],
};

describe("the servers' own functions", () => {
  test.each(Object.entries(LISTS))("each of %s is either harmless or refused", (server, count) => {
    const names = listed(server);
    expect(new Set(names).size).toBe(count);
    const reaching = names.filter((name) => !HARMLESS_FUNCTIONS.has(name));
    expect(reaching).toEqual(REACHING[server as keyof typeof REACHING]);
    // An operator is no name that stands in front of a parenthesis.
    const refused = names.filter((name) => /^\w+$/.test(name) && refuseWrite(`SELECT ${name}(a)`) !== undefined);
    expect(refused).toEqual(reaching);
  });

  test("a function that is on no server's list any more is no longer called harmless", () => {
    const all = new Set(Object.keys(LISTS).flatMap(listed));
    expect([...HARMLESS_FUNCTIONS].filter((name) => !all.has(name))).toEqual([]);
  });
});

describe("the confirmation", () => {
  const grammarOf = (id: string): SqlGrammar => {
    const engine = (manifest as unknown as ProviderManifest).engines.find((each) => each.id === id);
    if (!engine?.sqlText?.grammar) throw new Error(`the manifest states no grammar of ${id}`);
    return grammarFromFacts(engine.sqlText.grammar);
  };
  const hive = grammarOf("hive");
  const impala = grammarOf("impala");
  const asks = (grammar: SqlGrammar, statement: string): boolean => hasConfirmCodeForm(statement, grammar);
  const RUNS = ["reflect", "reflect2", "java_method", "try_reflect", "matchpath", "get_sql_schema"];

  test.each([...RUNS, "get_splits", "get_llap_splits"])("asks before a call of %s, in backticks too", (name) => {
    expect([asks(hive, `SELECT ${name}(a)`), asks(hive, `SELECT \`${name}\`(a)`)]).toEqual([true, true]);
    expect(asks(hive, `SELECT '${name}(a)'`)).toBe(false);
  });

  test("asks before every spelling that overwrites", () => {
    for (const statement of [
      "INSERT OVERWRITE t SELECT 1",
      "INSERT /*+ SHUFFLE */ OVERWRITE t SELECT 1",
      "INSERT /* a */ OVERWRITE TABLE t SELECT 1",
    ]) {
      expect([statement, asks(hive, statement), asks(impala, statement)]).toEqual([statement, true, true]);
    }
    expect(asks(impala, "INSERT [SHUFFLE] OVERWRITE t SELECT 1")).toBe(true);
    expect(asks(hive, "FROM t INSERT OVERWRITE LOCAL DIRECTORY 'a' SELECT 1")).toBe(true);
    for (const grammar of [hive, impala]) expect(asks(grammar, "SELECT `overwrite`, 'OVERWRITE' FROM t")).toBe(false);
  });

  test("asks before a statement is killed and a table replaced", () => {
    const asksFirst = (grammar: SqlGrammar, statement: string): boolean => {
      const [first = ""] = statement.split(" ");
      return formOperates(compileConfirmForms(grammar).operating, first, statement, first.length, grammar);
    };
    expect(asksFirst(hive, "KILL QUERY 'a'")).toBe(true);
    expect(asksFirst(impala, "KILL QUERY 'a'")).toBe(true);
    expect(asksFirst(hive, "CREATE OR REPLACE TABLE t AS SELECT 1")).toBe(true);
    expect(asksFirst(hive, "REPLACE TABLE t AS SELECT 1")).toBe(true);
    expect(asksFirst(hive, "CREATE TABLE t AS SELECT 1")).toBe(false);
  });
});
