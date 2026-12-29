/**
 * The read-only check under texts nobody chose: pieces of statements joined at random, with comments, quotes and
 * brackets between them. Each text that passes is read again by a reader of this test's own, which knows nothing of
 * the check's rules for keywords: it takes the text apart with one expression, and looks for a word that writes, for a
 * call of a function outside the list, and for options that are not the plain ones.
 *
 * What a run found is repeated with the seed it prints.
 */
import { expect, test } from "bun:test";
import { READ_FUNCTIONS } from "../../src/read-functions";
import { refuseWrite } from "../../src/read-only";

const TEXTS = 100_000;
const FIRST = ["SELECT", "SELECT 1,", "WITH a AS (SELECT 1) SELECT", "FROM t |> SELECT", "VALUES (1),", "(SELECT", "EXPLAIN SELECT", "DESCRIBE QUERY SELECT", "TABLE t |> WHERE", "SHOW TABLES", "INSERT INTO t", "MERGE", "1"]; // prettier-ignore
const NAMES = ["f", "abs", "read_files", "`secret`", "main.default.f", "system.builtin.`reflect`", "over", "values", "select", "`from`", "table", "in", "http_request", "FROM_JSON", "to_csv", "x.abs", "rollup", "grouping sets"]; // prettier-ignore
const PIECES = [
  "a", "t.b", "1", "1.5", "'x'", "'it''s'", "'a\\'b'", "r'\\'", "\"y\"", "`z`", "`a``b`", "NULL", "(", "(", ")", ")", ",", ",", "+", "=", ".", "::INT", "[", "]", "|>", ";", "->", "=>", ":p",
  "FROM", "FROM t", "WHERE", "AND", "NOT", "IN", "AS", "AS b", "ON", "BY", "ORDER BY", "GROUP BY", "WITH ROLLUP", "HAVING", "UNION ALL", "EXCEPT", "SELECT", "JOIN", "JOIN u USING", "LATERAL VIEW", "CASE WHEN", "THEN", "ELSE", "END", "OVER", "PARTITION BY", "LIMIT", "VALUES", "TABLE", "WITH", "STREAM", "INTERVAL", "TIMESTAMP AS OF", "PIVOT", "IS DISTINCT FROM", "BETWEEN", "LIKE", "TABLESAMPLE", "EXTEND", "map(", "map('mode', 'FAILFAST')", "map('path', 'x')", "'mode'", "DROP", "delete", "INTO", "CALL", "OVERWRITE", "`update`", "t.insert", "$$", "\\", "IDENTIFIER('a')",
]; // prettier-ignore
const JOINS = [" ", " ", " ", " ", "", "\n", "\t", "/* c */", "/*+ B(a) */", "/* a /* b */", " -- c\n", " -- ' \n", " -- \\\n", "/**/", " /* ' */ "]; // prettier-ignore

/** Numbers of a fixed run for a seed (a linear congruence), so that a failure can be repeated. */
function numbersFrom(seed: number): (below: number) => number {
  let state = seed >>> 0;
  return (below) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

/** A text cut into names, texts and signs, without its comments and hints; a backslash escapes, and a comment ends at the first end. */
const TOKEN = /\/\*[\s\S]*?\*\/|\*\/|--[^\n]*|r'[^']*'|'(?:[^'\\]|\\[\s\S])*'|"(?:[^"\\]|\\[\s\S])*"|`(?:[^`]|``)*`|\w+|\S/g; // prettier-ignore
const tokensOf = (text: string): string[] =>
  (text.match(TOKEN) ?? []).filter((each) => !/^(?:\/\*|\*\/|--)/.test(each));

const WRITES = /^(?:insert|update|delete|merge|into|overwrite|create|alter|drop|truncate|call|execute|grant|revoke)$/i;
/** Words that stand before a bracket in a query and call nothing there. */
const KEYWORDS = new Set("and as between by case distinct else except exists extend from group having in intersect interval is join lateral like limit not on or order over partition pivot rollup select sets stream table tablesample then union using values when where with all cube any some int b".split(" ")); // prettier-ignore

/** What a text that passed holds that no read does, or undefined. */
function foundIn(text: string): string | undefined {
  const tokens = tokensOf(text);
  for (const [at, token] of tokens.entries()) {
    const before = tokens[at - 1] ?? "";
    if (token === ";" && at < tokens.length - 1) return "a second statement";
    if (WRITES.test(token) && before !== ".") return `the word ${token}`;
    if (tokens[at + 1] !== "(" || !/^(?:[a-z_]\w*|`[\s\S]*)$/i.test(token)) continue;
    const name = token.replaceAll("`", "").toLowerCase();
    // A name with its columns: an alias, which a bracket that has ended or AS stands before, or the first of a WITH.
    if (/^(?:as|\)|with)$/i.test(before) || (token[0] !== "`" && before !== "." && KEYWORDS.has(name))) continue;
    if (!READ_FUNCTIONS.has(name)) return `a call of ${name}`;
    if (before === "." && !/^(?:builtin|`builtin`)$/i.test(tokens[at - 2] ?? ""))
      return `a call of ${name} in a schema`;
    if (["from_json", "to_csv"].includes(name)) {
      const [options] = argumentsBehind(tokens, at + 1).slice(name === "to_csv" ? 1 : 2);
      if (options !== undefined && options !== "map('mode','FAILFAST')") return `the options ${options}`;
    }
  }
  return undefined;
}

/** The arguments of the bracket at `open`, each as its tokens side by side. */
function argumentsBehind(tokens: readonly string[], open: number): string[] {
  const found = [""];
  let depth = 0;
  for (let at = open; at < tokens.length; at += 1) {
    const token = tokens[at] as string;
    if (token === "(") depth += 1;
    if (token === ")") depth -= 1;
    if (depth === 0) break;
    if (depth === 1 && token === ",") found.push("");
    else if (at > open) found[found.length - 1] += token;
  }
  return found;
}

test("the test's own reader finds what a text holds", () => {
  for (const [text, found] of [
    ["SELECT 1 /* DROP */ -- DROP\n, 'DROP', `drop`, t.drop", undefined],
    ["SELECT DROP", "the word DROP"],
    ["SELECT f /* c */ (1)", "a call of f"],
    ["SELECT x.abs(1)", "a call of abs in a schema"],
    ["SELECT from_json(a, b, map('path', 'x'))", "the options map('path','x')"],
    ["SELECT from_json(a, b, map('mode', 'FAILFAST')), abs(1)", undefined],
    ["SELECT 1; SELECT 2", "a second statement"],
  ] as const) {
    expect([text, foundIn(text)]).toEqual([text, found]);
  }
});

test(`${TEXTS.toLocaleString("en-US")} random texts: none that passes writes or calls what is not on the list`, () => {
  const seed = crypto.getRandomValues(new Uint32Array(1))[0] as number;
  const below = numbersFrom(seed);
  const of = (list: readonly string[]): string => list[below(list.length)] as string;
  const call = (): string => {
    const values = Array.from({ length: below(4) }, () => (below(4) === 0 ? call() : of(PIECES)));
    return `${of(NAMES)}${below(5) === 0 ? of(JOINS) : ""}(${values.join(", ")})`;
  };
  const found: string[] = [];
  let passed = 0;
  for (let each = 0; each < TEXTS; each += 1) {
    let text = of(FIRST);
    for (let left = 1 + below(6); left > 0; left -= 1) text += `${of(JOINS)}${below(3) === 0 ? call() : of(PIECES)}`;
    // Most random texts leave a bracket open, which is refused for that alone.
    text += ")".repeat(Math.max(0, tokensOf(text).reduce((open, token) => open + (token === "(" ? 1 : token === ")" ? -1 : 0), 0))); // prettier-ignore
    if (refuseWrite(text) !== undefined) continue;
    passed += 1;
    const holds = foundIn(text);
    if (holds !== undefined) found.push(`${holds}: ${JSON.stringify(text)}`);
  }
  expect({ seed, found: found.slice(0, 5) }).toEqual({ seed, found: [] });
  // Texts enough pass for the reading behind them to mean something.
  expect(passed).toBeGreaterThan(TEXTS / 50);
}, 60_000);
