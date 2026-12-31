/** What a text is before it is sent: which way it goes, what of it goes, and what is refused. */
import { describe, expect, test } from "bun:test";
import { STATEMENT_SENTENCES as S, readStatement } from "../../src/statement-kind";
import { FAULTS, readTokens } from "../../src/statement-reader";

const laneOf = (text: string, dialect: "g" | "p" = "g") => readStatement(text, dialect).lane;

test("the first word says which way a statement goes", () => {
  for (const word of ["INSERT", "update", "Delete"]) expect(laneOf(`${word} t`)).toBe("write");
  for (const word of ["CREATE", "ALTER", "DROP", "GRANT", "REVOKE", "ANALYZE", "RENAME", "REINDEX"]) {
    expect(laneOf(`${word} t`)).toBe("ddl");
  }
  for (const word of ["SELECT", "WITH", "FROM", "GRAPH", "CALL", "EXPORT", "SHOW", "nonsense", "1"]) {
    expect(laneOf(`${word} t`)).toBe("query");
  }
});

test("behind comments, hints and brackets it is the first word still", () => {
  expect(laneOf("-- a\n# b\r/* c */ @{PDML_MAX_PARALLELISM=1} INSERT INTO t (a) VALUES (1)")).toBe("write");
  expect(laneOf("/* /* a */ b */ /*@ FORCE_JOIN_ORDER=TRUE */ UPDATE t SET a = 1", "p")).toBe("write");
  expect(laneOf("((SELECT 1))")).toBe("query");
  expect(laneOf("`INSERT` INTO t")).toBe("query");
  expect(laneOf("'INSERT'")).toBe("query");
});

test("semicolons at the end are taken off with what stands behind them, and the place of the rest is kept", () => {
  expect(readStatement("\n SELECT 1 ; ;-- x", "g").text).toBe("\n SELECT 1 ");
  expect(readStatement("SELECT ';' -- ;", "g").text).toBe("SELECT ';' -- ;");
});

test.each([
  ["", S.empty],
  [" -- a\n/* b */;", S.empty],
  ["SELECT 1; SELECT 2", S.second],
  ["SELECT 1;;x", S.second],
  ["SELECT '\ud800'", S.surrogate],
  [`SELECT ${"1".repeat(1_000_000)}`, S.tooLong],
  ["BEGIN", S.transaction("BEGIN")],
  ["SAVEPOINT a", S.transaction("SAVEPOINT")],
  ["commit;", S.transaction("COMMIT")],
  ["SET x = 1", S.transaction("SET")],
])("%p is refused", (text, sentence) => {
  expect(() => readStatement(text.length > 100 ? text : text, "g")).toThrow(sentence);
});

test("a text that cannot be read to its end goes to the server, whose words say what is wrong", () => {
  expect(readStatement("SELECT 'a", "g")).toMatchObject({ lane: "query", fault: FAULTS.quote });
  expect(readStatement("INSERT INTO t VALUES ('a", "g").lane).toBe("write");
});

describe("where a quote, a comment and a hint end", () => {
  const read = (text: string, dialect: "g" | "p") => {
    const { tokens, fault } = readTokens(text, dialect);
    return [tokens.map(({ kind, value }) => (value === "" ? kind : value)).join(" "), fault];
  };
  test.each([
    ["g", "a -- b\rc", "a c", undefined],
    ["g", "a # b\nc", "a c", undefined],
    ["p", "a # b", "a # b", undefined],
    ["g", "/* /* */ a", "a", undefined],
    ["p", "/* /* */ a", "", FAULTS.comment],
    ["p", "/* /* */ a */ b", "b", undefined],
    ["g", "/*@ a=b */ c", "c", undefined],
    ["p", "/*@ a=b */ c", " a=b  c", undefined],
    ["g", "@{a=b} c", "a=b c", undefined],
    ["g", "'a\\'b' c", "text c", undefined],
    ["g", "r'a\\'b' c", "r text c", undefined],
    ["g", "'a\nb'", "", FAULTS.quote],
    ["g", "'''a\n'b''' c", "text c", undefined],
    ["g", '"" c', "text c", undefined],
    ["g", "`a.b` c", "a.b c", undefined],
    ["g", "`a\\`b` c", "a\\`b c", FAULTS.escapedName],
    ["p", "'a\\' c", "text c", undefined],
    ["p", "E'a\\'b' c", "E text c", undefined],
    ["p", "nameE'a' c", "nameE text c", undefined],
    ["p", "'a''b' c", "text c", undefined],
    ["p", '"a""b" c', 'a"b c', undefined],
    ["p", "$x$ ' $$ $x$ c", "text c", undefined],
    ["p", "a$b$c", "a$b$c", undefined],
    ["p", "$1 c", "$ number c", undefined],
    ["p", 'U&"a"', "U & a", FAULTS.unicodeName],
    ["g", "a\u00a0b", "a \u00a0 b", FAULTS.character],
    ["g", "@{a", "", FAULTS.hint],
  ] as const)("in %s: %p", (dialect, text, tokens, fault) => {
    expect(read(text, dialect)).toEqual([tokens, fault as never]);
  });
});
