/** Which route a statement goes to, and what goes to none. */
import { describe, expect, test } from "bun:test";
import { RqliteError } from "../../src/errors";
import { changesRows, verdictOf } from "../../src/gate";
import { readText } from "../../src/texts";
import { captured, VERSIONS } from "../helpers/captured";

const verdict = (text: string) => verdictOf(readText(text));

function refusal(text: string): string {
  try {
    verdict(text);
  } catch (error) {
    if (!(error instanceof RqliteError) || error.kind !== "refused-before-send") throw error;
    expect(error.message).toEndWith("Nothing was sent.");
    return error.message;
  }
  throw new Error(`nothing was refused: ${text}`);
}

describe("the route", () => {
  test.each([
    "SELECT 1",
    "VALUES (1)",
    "WITH x AS (SELECT 1) SELECT * FROM x",
    "with recursive c(n) as (select 1 union all select n + 1 from c limit 3) select n from c",
    "EXPLAIN SELECT 1",
    "EXPLAIN QUERY PLAN DELETE FROM t",
    "explain query plan with a as (select 1) insert into t select * from a",
    "SELECT temp.a, 'temp.a' FROM t AS temp",
    "SELECT 1 AS \"DROP TABLE t\", 'DELETE' /* INSERT */",
    "SELCT 1",
    "(SELECT 1)",
  ])("of a read: %s", (text) => {
    expect(verdict(text).route).toBe("read");
  });

  test.each([
    ["INSERT INTO t VALUES (';')", "INSERT"],
    ["insert or replace into t values (1)", "INSERT"],
    ["REPLACE INTO t VALUES (1)", "REPLACE"],
    ["UPDATE t SET a = 1", "UPDATE"],
    ["DELETE FROM t", "DELETE"],
    ["WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x", "INSERT"],
    ["WITH x AS MATERIALIZED (SELECT 1) UPDATE t SET a = 1", "UPDATE"],
    ["/* SELECT */ DELETE FROM t", "DELETE"],
    ["CREATE TABLE t(a)", "CREATE"],
    ["CREATE VIEW v AS SELECT temp.a FROM t AS temp", "CREATE"],
    ["DROP TABLE t", "DROP"],
    ["ALTER TABLE t ADD a", "ALTER"],
    ["ANALYZE", "ANALYZE"],
    ["REINDEX t", "REINDEX"],
    ["VACUUM", "VACUUM"],
    ["PRAGMA user_version = 3", "PRAGMA"],
    ["PRAGMA main.application_id(-3)", "PRAGMA"],
  ])("of a write: %s", (text, verb) => {
    expect(verdict(text)).toEqual({ route: "write", verb });
  });

  test("the rows of a change alone are counted", () => {
    const counted = ["INSERT INTO t VALUES (1)", "WITH x AS (SELECT 1) DELETE FROM t", "REPLACE INTO t VALUES (1)"];
    expect(counted.map((text) => changesRows(verdict(text)))).toEqual([true, true, true]);
    expect(["CREATE TABLE t AS SELECT 1", "REINDEX"].map((text) => changesRows(verdict(text)))).toEqual([false, false]);
  });
});

describe("no connection sends", () => {
  test.each(["BEGIN", "begin immediate", "COMMIT;", "END", "ROLLBACK TO a", "SAVEPOINT a", "RELEASE a"])(
    "a transaction: %s",
    (text) => {
      expect(refusal(text)).toContain("keeps no transaction open");
    },
  );

  test.each([
    "CREATE TEMP TABLE a(b)",
    "CREATE temporary VIEW a AS SELECT 1",
    "CREATE TABLE temp.a(b)",
    "CREATE VIRTUAL TABLE temp.a USING fts5(b)",
    "CREATE UNIQUE INDEX IF NOT EXISTS [temp].i ON t(a)",
    "CREATE TRIGGER TEMP.a AFTER INSERT ON t BEGIN SELECT 1; END",
    'DROP VIEW IF EXISTS "temp" . a',
    "ALTER TABLE 'temp'.a ADD b",
  ])("a temporary object: %s", (text) => {
    expect(refusal(text)).toContain("A temporary object of rqlite");
  });

  test("another database, a file on the node, or a plan of anything but a read or a change", () => {
    expect(refusal("ATTACH 'x' AS y")).toContain("attaches no other");
    expect(refusal("DETACH y")).toContain("attaches no other");
    expect(refusal("VACUUM main INTO 'x'")).toContain("would write a file");
    for (const text of ["EXPLAIN", "EXPLAIN PRAGMA user_version", "EXPLAIN QUERY PLAN CREATE TABLE a(b)"]) {
      expect(refusal(text)).toContain("EXPLAIN is sent for");
    }
  });
});

/** The PRAGMAs that are sent, each as it stands on one of the two lists of the document. */
const WITH_NAME = [
  ...["table_info", "table_xinfo", "table_list", "index_list", "index_info", "index_xinfo", "foreign_key_list"],
  ...["foreign_key_check", "integrity_check", "quick_check"],
];
const ALONE = [
  ...["application_id", "collation_list", "compile_options", "database_list", "encoding", "foreign_keys"],
  ...["freelist_count", "function_list", "module_list", "page_count", "page_size", "pragma_list", "schema_version"],
  "user_version",
];

describe("a PRAGMA", () => {
  test("on the lists reads, alone, in quotes, of the schema and as a table", () => {
    for (const name of [...WITH_NAME, ...ALONE]) {
      for (const text of [`PRAGMA ${name}`, `pragma main . "${name}"`, `SELECT * FROM pragma_${name}`]) {
        expect(verdict(text).route).toBe("read");
      }
    }
    for (const name of WITH_NAME) expect(verdict(`PRAGMA ${name}('a')`).route).toBe("read");
  });

  test("on the lists goes nowhere with anything else behind it", () => {
    for (const name of ALONE) {
      expect(refusal(`PRAGMA ${name} = x`)).toContain("not one this package sends");
      expect(refusal(`PRAGMA ${name}(x)`)).toContain("not one this package sends");
    }
    for (const text of ["table_info = t", "table_info(a, b)", "user_version = 1 2", "user_version = -", "main."]) {
      expect(refusal(`PRAGMA ${text}`)).toContain("not one this package sends");
    }
  });

  test("in the form of a table is told as a name, which may be a value or a table of the user's own", () => {
    for (const text of ["SELECT * FROM pragma_optimize", "SELECT 'pragma_mine'", "SELECT a AS pragma_a FROM t"]) {
      expect(refusal(text)).toBe(
        "The text holds a name pragma_<name> that this package does not send, as a table, a column or a whole text in quotes. Nothing was sent.",
      );
    }
    expect(verdict("SELECT 'pragma_' || 'mine', 'a pragma_mine'").route).toBe("read");
  });

  /** Every spelling of a PRAGMA: as a statement, as a table, in the text of an object and behind an EXPLAIN. */
  const FORMS: readonly ((name: string) => string)[] = [
    (name) => `PRAGMA ${name}`,
    (name) => `PRAGMA ${name} = 1`,
    (name) => `PRAGMA ${name}(1)`,
    (name) => `PRAGMA main.${name}`,
    (name) => `PRAGMA "main" . "${name}" = 1`,
    (name) => `pragma '${name}'`,
    (name) => `PRAGMA [${name}] = 1`,
    (name) => `PRAGMA \`${name.toUpperCase()}\`(1)`,
    (name) => `PRAGMA/* x */${name}/* y */=/* z */1`,
    (name) => `PRAGMA -- x\n main -- y\n . ${name}`,
    (name) => `SELECT * FROM pragma_${name}`,
    (name) => `SELECT * FROM pragma_${name}(1)`,
    (name) => `SELECT * FROM main.PRAGMA_${name.toUpperCase()}`,
    (name) => `SELECT * FROM "pragma_${name}"`,
    (name) => `SELECT * FROM [pragma_${name}]/**/(1)`,
    (name) => `SELECT * FROM \`pragma_${name}\``,
    (name) => `SELECT * FROM 'pragma_${name}'`,
    (name) => `SELECT 1 WHERE 1 IN pragma_${name}`,
    (name) => `WITH a AS (SELECT * FROM pragma_${name}) SELECT * FROM a`,
    (name) => `INSERT INTO t SELECT * FROM pragma_${name}`,
    (name) => `CREATE VIEW v AS SELECT * FROM pragma_${name}`,
    (name) => `CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT * FROM pragma_${name}; END`,
    (name) => `SELECT * FROM \ufeffpragma_${name}`,
    (name) => `CREATE TRIGGER begin AFTER INSERT ON t BEGIN SELECT 1; END; PRAGMA ${name}`,
    (name) => `EXPLAIN PRAGMA ${name}`,
    (name) => `EXPLAIN QUERY PLAN PRAGMA ${name}`,
    (name) => `EXPLAIN SELECT * FROM pragma_${name}`,
  ];

  test.each(VERSIONS)("of rqlite %s that is on no list goes nowhere, in no spelling", (version) => {
    const { pragmas } = captured(version);
    expect(pragmas).toEqual(expect.arrayContaining([...WITH_NAME, ...ALONE]));
    const others = pragmas.filter((name) => !WITH_NAME.includes(name) && !ALONE.includes(name));
    expect(others.length).toBeGreaterThan(30);
    const sent = others
      .flatMap((name) => FORMS.map((form) => form(name)))
      .filter((text) => {
        try {
          return verdict(text) !== undefined;
        } catch (error) {
          return !(error instanceof RqliteError);
        }
      });
    expect(sent).toEqual([]);
  });
});
