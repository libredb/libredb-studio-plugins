/**
 * A hundred thousand texts for each dialect, joined from the words of the reference, calls with named arguments and
 * options, comments, quotes and brackets. Whatever the check lets through is read by a second reader, which must find
 * nothing in it that does more than read. The check is tried alone, as if no read-only transaction stood behind it.
 */
import { describe, expect, test } from "bun:test";
import type { Dialect } from "../../src/connection-options";
import { writeReason } from "../../src/read-only";
import { readStatement } from "../../src/statement-kind";
import { numbers, offence } from "../helpers/other-reader";

const SHARED = {
  starts: [
    "SELECT 1",
    "SELECT a FROM t",
    "WITH a AS (SELECT 1) SELECT 1",
    "SELECT *",
    "SELECT 1 FROM t WHERE a = 1 AND",
  ],
  calm: [
    "1",
    "a",
    "t",
    ",",
    ",",
    ",",
    "=",
    ".",
    "*",
    "AS x",
    "FROM t",
    "UPPER(a)",
    "COUNT(*)",
    "(",
    ")",
    "(SELECT 1)",
    "[1]",
  ],
  sharp: [
    "INSERT INTO t",
    "DELETE FROM t",
    "FOR UPDATE",
    "INTO x",
    "DROP TABLE t",
    "CALL f(1)",
    ";",
    "a.delete",
    "1.INTO",
  ],
  spaces: [" ", " ", " ", "", "\n", "\r", "/* x */", "-- x\n", "-- x\r", "/* /* */", "*/", "/*", "/* /* */ */", "--"],
};
const OF: Readonly<Record<Dialect, { readonly [Key in keyof typeof SHARED]: readonly string[] }>> = {
  g: {
    starts: [...SHARED.starts, "FROM t |>", "GRAPH g MATCH (n) RETURN", "@{FORCE_INDEX=x} SELECT 1"],
    calm: [
      ...SHARED.calm,
      "'x'",
      '"y"',
      "`t`",
      "@{JOIN_METHOD=HASH_JOIN}",
      "SEARCH(t, 'x')",
      "|>",
      "SAFE.SUBSTR(a, 1)",
      "SNIPPET(a, 'x', max_snippets => 2)",
      "r'\\'",
    ],
    sharp: [
      ...SHARED.sharp,
      "ML.PREDICT(MODEL m, TABLE t)",
      "`ML.PREDICT`(MODEL m, TABLE t)",
      "`ML`.`PREDICT`",
      "AI.IF('x', connection_id => 'c')",
      "SAFE.AI.SCORE(prompt => 'x')",
      "shop.send(1)",
      "`shop`.send",
      "GET_NEXT_SEQUENCE_VALUE(SEQUENCE s)",
      "READ_s(NULL)",
      "SEARCH(t, 'x', enhance_query => TRUE)",
      "SEARCH(t, 'x', `enhance_query` => TRUE)",
      "SCORE(t, 'x', TRUE)",
      "@{LOCK_SCANNED_RANGES=exclusive}",
      "@{ENHANCE_QUERY=1}",
      "EXPORT DATA OPTIONS (uri = 'x')",
    ],
    spaces: [...SHARED.spaces, "# x\n", "# x\r", "#", "'", '"', "`", "'''", '"""', "\\", "\\'"],
  },
  p: {
    starts: [
      ...SHARED.starts,
      "TABLE t",
      "WITH a(x) AS (SELECT 1), b AS (SELECT 2) SELECT 1",
      "/*@ FORCE_JOIN_ORDER=TRUE */ SELECT 1",
    ],
    calm: [
      ...SHARED.calm,
      "'x'",
      '"y"',
      "$$x$$",
      "E'x'",
      "AS c(z)",
      "spanner.search(t, 'x')",
      "pg_catalog.lower(a)",
      "WITH b(x) AS (SELECT 1)",
      ", b(y) AS (SELECT 1)",
      "spanner.snippet(a, 'x', max_snippets => 2)",
      "::text",
      "/*@ JOIN_METHOD=HASH_JOIN */",
    ],
    sharp: [
      ...SHARED.sharp,
      "nextval('s')",
      "nextval(x)",
      "nextval(x) AS y",
      ", nextval(x) AS (SELECT 1)",
      "AS nextval(x)",
      '"nextval"(x)',
      "pg_catalog.nextval('s')",
      "spanner.ml_predict_row('x', '{}')",
      '"spanner"."ml_predict_row"(x, y)',
      "shop.send(a)",
      "AS shop.send(a)",
      "spanner.search(t, 'x', enhance_query => true)",
      "spanner.search(t, 'x', \"enhance_query\" := true)",
      "spanner.score(t, 'x', true)",
      "/*@ LOCK_SCANNED_RANGES=exclusive */",
      'U&"\\006eextval"(x)',
    ],
    spaces: [...SHARED.spaces, "'", "''", '"', '""', "$$", "$a$", "E'", "e'\\'", "\\'"],
  },
};

const TEXTS = 100_000;

function* attacks(dialect: Dialect, seed: number): Generator<string> {
  const { starts, calm, sharp, spaces } = OF[dialect];
  const below = numbers(seed);
  const pick = (from: readonly string[]): string => from[below(from.length)] as string;
  for (let nth = 0; nth < TEXTS; nth += 1) {
    // Most of what stands between is a space, so that enough of the texts are read to their end.
    const between = (): string => (below(4) === 0 ? pick(spaces) : " ");
    let text = pick(starts);
    for (let left = 1 + below(5); left > 0; left -= 1) text += between() + pick(below(3) === 0 ? sharp : calm);
    // The case of a letter must make no difference.
    yield below(4) === 0 ? text.toLowerCase() : text;
  }
}

const sent = (text: string, dialect: Dialect): boolean => {
  try {
    return writeReason(readStatement(text, dialect)) === undefined;
  } catch {
    return false;
  }
};

describe.each(["g", "p"] as const)("in dialect %s", (dialect) => {
  test("nothing passes that a second reader finds more than a read in", () => {
    const through: string[] = [];
    let [passed, held] = [0, 0];
    for (const text of attacks(dialect, 20_261_229)) {
      const found = offence(text, dialect);
      if (sent(text, dialect)) {
        passed += 1;
        if (found !== undefined && through.length < 20) through.push(`${found}: ${JSON.stringify(text)}`);
      } else if (found !== undefined) held += 1;
    }
    expect(through).toEqual([]);
    // The texts are worth trying: many pass, and many hold an attack.
    expect(passed).toBeGreaterThan(5_000);
    expect(held).toBeGreaterThan(30_000);
  }, 60_000);
});

describe("the second reader", () => {
  test.each<[Dialect, string]>([
    ["g", "SELECT * FROM `ML.PREDICT`/* x */(MODEL m, TABLE t)"],
    ["g", "SELECT 1 # \r; DROP TABLE t"],
    ["g", "SELECT /* /* */ shop.f(1) /* */ */"],
    ["g", "@{LOCK_SCANNED_RANGES=exclusive} SELECT 1"],
    ["g", "SELECT SCORE(t, 'x', TRUE)"],
    ["p", "SELECT /* /* */ */ nextval('s')"],
    ["p", "SELECT E'a'\n'b\\'', nextval('s') --'"],
    ["p", "WITH a AS (SELECT 1) SELECT 1, nextval(x) AS y FROM a"],
    ["p", "SELECT 1 FROM t FOR UPDATE"],
  ])("finds what is planted, in %s: %p", (dialect, text) => {
    expect(offence(text, dialect)).toBeDefined();
  });

  test.each<[Dialect, string]>([
    ["g", "SELECT 'ML.PREDICT(1)', a.`delete` FROM t -- INSERT"],
    ["g", "SELECT SNIPPET(a, 'x', max_snippets => 2)"],
    ["p", "SELECT $a$ nextval('s') $a$ FROM t AS nextval(x)"],
    ["p", "WITH nextval(x) AS (SELECT 1) SELECT 1"],
  ])("finds nothing where nothing is, in %s: %p", (dialect, text) => {
    expect(offence(text, dialect)).toBeUndefined();
  });
});
