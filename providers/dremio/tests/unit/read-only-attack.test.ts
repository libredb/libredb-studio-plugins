/**
 * The read-only check under texts nobody chose: pieces of statements joined at random, with comments, quotes and
 * brackets between them, and nothing between them wherever the lexer needs nothing. Each text that passes is read again
 * by a reader of this test's own, one expression that takes the text apart, which looks for a word that writes and for
 * a call of a function outside the list.
 *
 * What a run found is repeated with the seed it prints.
 */
import { expect, test } from "bun:test";
import { functionsOf } from "../../src/read-functions";
import { refuseWrite } from "../../src/read-only";

const TEXTS = 100_000;
const FIRST = ["SELECT", "SELECT 1,", "SELECT 1.", "WITH a AS (SELECT 1) SELECT", "WITH a(b) AS (SELECT 1) SELECT", "WITH a AS (SELECT 1),", "VALUES (1),", "(SELECT", "EXPLAIN PLAN FOR SELECT", "DESCRIBE SELECT", "DESC", "SHOW TABLES", "SHOW CREATE TABLE", "INSERT INTO t", "MERGE", "1"]; // prettier-ignore
const NAMES = ["f", "F1", "abs", "\"f\"", "\"abs\"", "Business.f", "Business.\"abs\"", "sys.reflection_lineage", "sys.f", "over", "values", "select", "\"from\"", "table", "in", "sets", "grouping sets", "external_query", "match_recognize", "truncate", "count", "\u017fum", "varchar", "case", "x.abs"]; // prettier-ignore
const PIECES = [
  "a", "t.b", "1", "1.5", "1.", ".5", "1e5", "1e", "0x1", "'x'", "'it''s'", "'a\\'", "'--'", "'/*'", "\"y\"", "\"a\"\"b\"", "\"/*\"", "NULL", "(", "(", ")", ")", ",", ",", "+", "-", "/", "*", "=", ".", "||", "[", "]", ";", "=>", "U&", "_", "$",
  "FROM", "FROM t", "WHERE", "AND", "NOT", "IN", "AS", "AS b", "ON", "BY", "ORDER BY", "GROUP BY", "HAVING", "UNION ALL", "EXCEPT", "SELECT", "JOIN", "USING", "LATERAL", "CASE WHEN", "THEN", "ELSE", "END", "OVER", "PARTITION BY", "LIMIT", "VALUES", "TABLE", "WITH", "WITH f(a) AS (SELECT 1)", ", f(a) AS (SELECT 1)", "INTERVAL", "PIVOT", "UNNEST", "FILTER", "BETWEEN", "LIKE", "QUALIFY",
  "DROP", "delete", "INTO", "CALL", "\"update\"", "t.insert", "in\u017fert", "$$", "\\", "`a`", "{",
]; // prettier-ignore
const JOINS = ["", "", "", "", " ", " ", " ", " ", "\n", "\r", "\t", "\f", "/* c */", "/**/", "/***/", "/****/", "/** x */", "/*/ y */", "/*+ h */", "/*+/ h */", "/* a /* b */", "/*'*/", "/*\"*/", "-- c\n", "-- '\r", "--\n", "-- \u2028", "// d\n", "//\r", "*/"]; // prettier-ignore

/** Numbers of a fixed run for a seed (a linear congruence), so that a failure can be repeated. */
function numbersFrom(seed: number): (below: number) => number {
  let state = seed >>> 0;
  return (below) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

/** A text cut as the server cuts it: comments with the odd one of three stars, texts, names, numbers, words, signs. */
const TOKEN = /\/\*(?!\+[^/])(?:\*[^/])?[\s\S]*?\*\/|(?:--|\/\/)[^\n\r]*|'(?:[^']|'')*'|"(?:[^"]|"")*"|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|[\p{L}_$][\p{L}\d_$]*|\S/gu; // prettier-ignore
const tokensOf = (text: string): string[] =>
  (text.match(TOKEN) ?? []).filter((each) => !/^(?:\/\*|--|\/\/)/.test(each));

const WRITES = /^(?:insert|update|delete|merge|into|create|alter|drop|call|grant|revoke)$/i;
/** Words that stand before a bracket in a query and call nothing there. */
const KEYWORDS = new Set("ALL AND AS BETWEEN BY CASE EXCEPT EXISTS FILTER FROM GROUP HAVING IN JOIN LATERAL LIKE LIMIT NOT ON OR OVER PIVOT QUALIFY SELECT TABLE THEN ELSE UNION UNNEST USING VALUES VARCHAR WHEN WHERE".split(" ")); // prettier-ignore
const FUNCTIONS = functionsOf("26.0.5");

/** What a text that passed holds that no read does, or undefined. */
function foundIn(text: string): string | undefined {
  const tokens = tokensOf(text);
  for (const [at, token] of tokens.entries()) {
    const before = tokens[at - 1] ?? "";
    const upper = token.toUpperCase();
    if (token === ";" && tokens.slice(at).some((each) => each !== ";")) return "a second statement";
    const isShown = upper === "CREATE" && at === 1 && /^show$/i.test(before);
    if (WRITES.test(upper) && before !== "." && !isShown) return `the word ${token}`;
    if (tokens[at + 1] !== "(" || !/^(?:[\p{L}_$]|")/u.test(token)) continue;
    // A name with its columns: an alias, which a bracket that has ended or AS stands before.
    if (/^(?:as|\))$/i.test(before) || (token[0] !== '"' && before !== "." && KEYWORDS.has(upper))) continue;
    if (upper === "SETS" && /^grouping$/i.test(before)) continue;
    const name = upper.replaceAll('"', "");
    if (
      before === "." &&
      /^sys$/i.test(tokens[at - 2] ?? "") &&
      name === "REFLECTION_LINEAGE" &&
      tokens[at - 3] !== "."
    )
      continue;
    if (before === "." || !FUNCTIONS.has(name)) {
      // An entry of a WITH: a name, its columns, and a query behind AS.
      const rest = tokens.slice(at + 1).join(" ");
      if (/^(?:with|,)$/i.test(before) && /^\( [\p{L}_$"][^ ]* (?:, [\p{L}_$"][^ ]* )*\) as \(/iu.test(rest)) continue;
      return `a call of ${name}`;
    }
  }
  return undefined;
}

test("the test's own reader finds what a text holds", () => {
  for (const [text, found] of [
    ["SELECT 1 /* DROP */ -- DROP\n, 'DROP', \"drop\", t.drop", undefined],
    ["SELECT DROP", "the word DROP"],
    ["SELECT f /* c */ (1)", "a call of F"],
    ['SELECT "f"(1)', "a call of F"],
    ["SELECT 1.f(1)", "a call of F"],
    ["SELECT x.abs(1)", "a call of ABS"],
    ["SELECT 1 /***/ ' */, f(1) --'", "a call of F"],
    ["SELECT 1 --'\r, f(1)", "a call of F"],
    ["SELECT 1; SELECT 2", "a second statement"],
    ["WITH f(a) AS (SELECT 1) SELECT ABS(1)", undefined],
  ] as const) {
    expect([text, foundIn(text)]).toEqual([text, found]);
  }
});

test(`${TEXTS.toLocaleString("en-US")} random texts: none that passes writes or calls what is not on the list`, () => {
  const seed = crypto.getRandomValues(new Uint32Array(1))[0] as number;
  const below = numbersFrom(seed);
  const of = (list: readonly string[]): string => list[below(list.length)] as string;
  const call = (): string => {
    const values = Array.from({ length: below(3) }, () => (below(4) === 0 ? call() : of(PIECES)));
    return `${of(NAMES)}${below(4) === 0 ? of(JOINS) : ""}(${values.join(",")})`;
  };
  const found: string[] = [];
  let passed = 0;
  for (let each = 0; each < TEXTS; each += 1) {
    // One join for most of a text, so that enough of them hold nothing the check refuses for its form alone.
    const most = of(["", " ", " ", "\n", "/**/"]);
    const join = (): string => (below(6) === 0 ? of(JOINS) : most);
    let text = of(FIRST);
    for (let left = 1 + below(6); left > 0; left -= 1) text += `${join()}${below(3) === 0 ? call() : of(PIECES)}`;
    // Most random texts leave a bracket open, which is refused for that alone.
    const open = tokensOf(text).reduce((sum, token) => sum + (token === "(" ? 1 : token === ")" ? -1 : 0), 0);
    text += ")".repeat(Math.max(0, open));
    if (refuseWrite(text, "26.0.5") !== undefined) continue;
    passed += 1;
    const holds = foundIn(text);
    if (holds !== undefined) found.push(`${holds}: ${JSON.stringify(text)}`);
  }
  expect({ seed, found: found.slice(0, 5) }).toEqual({ seed, found: [] });
  // Texts enough pass for the reading behind them to mean something.
  expect(passed).toBeGreaterThan(TEXTS / 50);
}, 60_000);
