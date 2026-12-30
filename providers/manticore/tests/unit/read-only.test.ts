/**
 * The gate: what a read-only connection sends, held to every first word of the server's five grammars and of its second
 * process, and what is refused on every connection.
 */
import { describe, expect, test } from "bun:test";
import { refuseWrite } from "../../src/read-only";
import { readStatement } from "../../src/text";
import source from "../fixtures/source-words.json" with { type: "json" };
import { refused } from "../helpers/refused";

const pass = (text: string, readOnly = true) => refuseWrite({ readOnly, statement: readStatement(text) });
const said = (text: string, readOnly = true) => refused(() => pass(text, readOnly));
const notKnown = (name: string) =>
  `${name} is not a read this package knows, and this connection is read-only: turn off Read-only in its settings to run it. Nothing was sent.`;

const SELECTS = [
  "SELECT 1",
  "SELECT id, sum(n) FROM t WHERE MATCH('fox') GROUP BY n HAVING count(*)>1 ORDER BY n ASC LIMIT 5",
  "select avg ( n ), `sin`(n), COUNT(DISTINCT n) from t where n in (1,2) and (id>5 or n not in(3))",
  "SELECT * FROM (SELECT id FROM t ORDER BY id ASC LIMIT 50) ORDER BY id DESC LIMIT 5",
  "SELECT id FROM t WHERE MATCH('a') OPTION ranker=sph04, field_weights=(title=10, body=3) FACET n FACET s",
  "SELECT id FROM t WHERE MATCH('a') OPTION ranker=expr('sum(lcs*user_weight)*1000+bm25 + top(word_count)')",
  "SELECT id, knn_dist() FROM t WHERE KNN(v, 5, (0.1,0.2)) AND s='words'",
  "SELECT SNIPPET(title,'fox','around=5') FROM t",
  "SELECT REMOVE_REPEATS((SELECT id,n FROM t LIMIT 5), n, 0, 10)",
  "SELECT @@version",
  "SELECT id FROM t WHERE id IN @list",
  "SELECT id FROM a LEFT JOIN b ON (a.id=b.id) /*+ NO_DOCIDINDEX(id) */",
];
const LIKE = ["TABLES", "DATABASES", "SCHEMAS", "STATUS", "VARIABLES", "GLOBAL VARIABLES", "SESSION VARIABLES"];
const BARE = ["THREADS", "QUERIES", "VERSION", "PLUGINS", "AGENT STATUS", "COLLATION", "CHARACTER SET", "PERMISSIONS"];
const FORMS = [
  ...["DESC t", "describe `order`", "DESC t TABLE", "DESC t LIKE 'a%'", "DESC Manticore.t", "DESC c:t"],
  ...["EXPLAIN QUERY t 'a b'", "EXPLAIN QUERY t 'a b' OPTION format=dot"],
  ...LIKE.flatMap((what) => [`SHOW ${what}`, `SHOW ${what} LIKE '%'`]),
  ...["CREATE TABLE t", "TABLE t STATUS", "TABLE t SETTINGS", "TABLE t INDEXES", "TABLE STATUS"].map(
    (of) => `SHOW ${of}`,
  ),
  ...["COLUMNS FROM t", "FIELDS FROM t", ...BARE, "LOCKS", "SOURCES", "MVS"].map((of) => `SHOW ${of}`),
];
const CALLS = [
  "CALL KEYWORDS('a','t')",
  "CALL SUGGEST('a','t', 5 AS limit)",
  "CALL QSUGGEST('a','t')",
  "CALL PQ('t',('{\"a\":1}'),1 AS query)",
  "CALL SNIPPETS('a','t','b')",
];

describe("a read-only connection", () => {
  test.each([...SELECTS, ...FORMS, ...CALLS])("sends %s", (text) => {
    expect(() => pass(text)).not.toThrow();
  });

  test.each(FORMS)("and not %s with one word more", (text) => {
    expect(said(`${text} INTO`)).toStartWith(text.split(" ")[0] as string);
  });

  test("a comment and a line break between any two words change nothing", () => {
    for (const text of FORMS) {
      const [apart, broken] = [text.replaceAll(" ", " /* c */ "), text.replaceAll(" ", "\r\n\t")];
      expect(() => pass(apart)).not.toThrow();
      expect(() => pass(broken)).not.toThrow();
    }
  });

  test("sends no statement of another first word, of any version", () => {
    const words = new Set(Object.values(source).flatMap(({ firstWords }) => firstWords.split(" ")));
    for (const more of ["RESTORE", "TEST", "ENABLE", "DISABLE", "WITH", "ſHOW", "ſELECT"]) words.add(more);
    expect(words.size).toBeGreaterThan(45);
    for (const word of words) {
      if (["SELECT", "SHOW", "DESC", "DESCRIBE", "EXPLAIN", "CALL"].includes(word)) continue;
      for (const text of [word, `${word} TABLES`, `${word} t`, `/* c */ ${word.toLowerCase()} TABLE t`]) {
        expect(said(text)).toMatch(/(?:Nothing was|It is not) sent\.$/);
      }
    }
  });

  test.each([
    ["INSERT INTO t (id) VALUES (1)", "INSERT"],
    ["KILL 5", "KILL"],
    ["SET GLOBAL n=1", "SET"],
    ["SHOW TOKEN", "SHOW TOKEN"],
    ["SHOW TOKEN FOR 'a'", "SHOW TOKEN"],
    ["SHOW SETTINGS", "SHOW SETTINGS"],
    ["SHOW META", "SHOW META"],
    ["SHOW FULL TABLES", "SHOW FULL"],
    ["SHOW TABLE t STATUS LIKE 'a'", "SHOW TABLE"],
    ["CALL AUTOCOMPLETE('a','t')", "CALL AUTOCOMPLETE"],
    ["CALL CHAT('a','t')", "CALL CHAT"],
    ["CALL `KEYWORDS`('a','t')", "CALL KEYWORDS"],
    ["DESCRIBE CHAT MODEL m", "DESCRIBE"],
    ["(SELECT 1)", "("],
    ["`SELECT` 1", "SELECT"],
    ["SELECT sleep(1)", "sleep"],
    ["SELECT `sleep`(1)", "sleep"],
    ["SELECT Sleep /* c */ (1)", "Sleep"],
    ["SELECT sleep\n(1) FROM t", "sleep"],
    ["SELECT j.sleep(1) FROM t", "sleep"],
    ["SELECT id FROM t WHERE abs(sleep(1))>0", "sleep"],
    ["SELECT id FROM t FACET sleep(1)", "sleep"],
    ["SELECT id FROM t OPTION ranker=expr('sum(lcs)+sleep(1)')", "sleep"],
    ["SELECT id FROM t OPTION `ranker` = export('`sleep` (1)')", "sleep"],
    ["SELECT expr(1) FROM t", "expr"],
    ["SELECT top(1) FROM t", "top"],
  ])("does not send %s", (text, name) => {
    expect(said(text)).toBe(notKnown(name));
    expect(() => pass(text, false)).not.toThrow();
  });

  test("does not send a search by a text the server turns into a vector", () => {
    for (const text of [
      "SELECT id FROM t WHERE HYBRID_MATCH('words')",
      "SELECT id FROM t WHERE `hybrid_match` ('words', v)",
      "SELECT id FROM t WHERE KNN(v, 5, 'words')",
      "SELECT id FROM t WHERE knn /* c */ (v, 'words', { ef=5 })",
      "SELECT id FROM t WHERE KNN(v, 5, (1,2)) AND KNN(v, (3), 'words')",
    ]) {
      expect(said(text)).toStartWith("The server turns this text into a vector");
      expect(() => pass(text, false)).not.toThrow();
    }
  });

  test("refuses a quoted value of a search that holds a statement, a setting or a search by a text", () => {
    for (const text of [
      "SELECT id FROM t WHERE s = 'a; select b'",
      "SELECT id FROM t WHERE s = 'a; /* c */ show b'",
      "SELECT id FROM t WHERE s IN ('a', 'b;set c')",
      "SELECT * FROM information_schema.tables WHERE table_name='t;TOKEN'",
      "SELECT id FROM t WHERE s = 'a token_filter=b'",
      "SELECT id FROM t WHERE s = 'a ranker = b'",
      "SELECT id FROM t WHERE s = '1.5`token_filter`=b'",
      "SELECT id FROM t WHERE s = '1.5 knn/* c */(b)'",
      "SELECT id FROM t WHERE s = 'a knn (b)'",
      "SELECT id FROM t WHERE MATCH('it\\'s a; show b')",
    ]) {
      expect(said(text)).toStartWith("A quoted value of this search holds a statement, a library");
      expect(() => pass(text, false)).not.toThrow();
    }
    for (const text of [
      "SELECT id FROM t WHERE s = 'a;b' AND s2 = 'Acme (UK); it\\'s selected'",
      "SELECT id FROM t WHERE MATCH('one; show two')",
      "SELECT id FROM t WHERE s IN ('select', 'the show', 'an option')",
    ]) {
      expect(() => pass(text)).not.toThrow();
    }
  });

  test("does not send what opens a file or loads a library of the server", () => {
    for (const text of [
      "SELECT SNIPPET(title,'x','load_files=1') FROM t",
      "SELECT SNIPPET(title,'x','LOAD\\_FILES=1') FROM t",
      "CALL SNIPPETS('/etc/hostname','t','x',1 AS load_files)",
      "CALL SNIPPETS('a','t','x',1 AS `load_files_scattered`)",
    ]) {
      expect(said(text)).toStartWith("This names a setting that opens files of the server");
    }
    for (const option of [
      "token_filter='a.so:b'",
      "`token_filter` = 'a.so:b'",
      "token_filter_options='b'",
      "ranker=mine",
      "ranker=mine('a')",
    ]) {
      expect(said(`SELECT id FROM t OPTION max_matches=5, ${option}`)).toStartWith("This names a setting that loads");
    }
  });
});

describe("every connection", () => {
  test.each([true, false])("refuses what would hold for a session, read-only %p", (readOnly) => {
    for (const word of [
      "BEGIN",
      "START TRANSACTION",
      "COMMIT",
      "ROLLBACK",
      "SAVEPOINT a",
      "USE a",
      "lock TABLES t read",
    ]) {
      expect(said(word, readOnly)).toStartWith("Each statement has a session of its own here");
    }
    for (const text of [
      "UNLOCK TABLES",
      "SET autocommit=0",
      "SET NAMES utf8",
      "SET @a=(1)",
      "set /* c */ @@global.a=1",
    ]) {
      expect(said(text, readOnly)).toStartWith("Each statement has a session of its own here");
    }
    expect(said("DEBUG shutdown 'x'", readOnly)).toBe(
      "This is a command for the server's own developers. It is not sent.",
    );
  });

  test("refuses an UPDATE that gives its table another name", () => {
    for (const text of [
      "UPDATE t x SET x.s='a.b' WHERE x.id=1",
      "update c:t /* c */ t set t.n=1 WHERE id=1",
      "UPDATE manticore.t AS x SET n=1 WHERE id=1",
      "UPDATE `t` `x` SET n=1 WHERE id=1",
    ]) {
      expect(said(text, false)).toStartWith("Manticore gives the table of an UPDATE no other name.");
    }
    for (const text of [
      "UPDATE t SET n=1",
      "update c:t set n=1",
      "UPDATE `manticore`.`t` SET n=1",
      "UPDATE a, b SET n=1",
    ]) {
      expect(() => pass(text, false)).not.toThrow();
    }
  });

  test.each([true, false])("refuses the name t beside a quoted text that would change, read-only %p", (readOnly) => {
    for (const text of [
      "SELECT t.* FROM a t WHERE s='me@example.org'",
      "SELECT id, T . * FROM a T WHERE MATCH('plan t')",
      "SELECT * FROM a t WHERE t.n>0 AND s='plan t'",
      "SELECT * FROM manticore.a AS t WHERE s='a.b'",
      "SELECT t.* FROM `t` WHERE s='a.b'",
    ]) {
      expect(said(text, readOnly)).toStartWith("Not every version of Manticore takes the name t for a table");
    }
    for (const text of [
      "SELECT * FROM t WHERE s='me@example.org'",
      "SELECT t.* FROM a t WHERE s='one two' AND f>1.5",
      "SELECT * FROM a x WHERE s='a.b'",
      "SELECT t.id FROM t LEFT JOIN b ON t.id=b.id WHERE s='a.b'",
      "SELECT b.* FROM a LEFT JOIN b ON a.id=b.id WHERE s='a.b'",
      "SELECT t.id*2 FROM t WHERE s='a.b'",
    ]) {
      expect(() => pass(text, readOnly)).not.toThrow();
    }
  });

  test("a connection that may write sends the rest", () => {
    for (const text of ["SET GLOBAL n=1", "INSERT INTO t (id) VALUES (1)", "DROP TABLE t", "KILL 5", "SHOW TOKEN"]) {
      expect(() => pass(text, false)).not.toThrow();
    }
  });
});
