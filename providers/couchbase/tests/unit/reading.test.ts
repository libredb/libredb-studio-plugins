/** Which statements only read, so that one whose rows nobody wants any more is stopped where it stands. */
import { expect, test } from "bun:test";
import { onlyReads } from "../../src/reading";

const READS = [
  "SELECT 1",
  "select raw t from t",
  "WITH a AS (SELECT 1) SELECT * FROM a",
  "FROM t SELECT t.a",
  "(SELECT 1) UNION (SELECT 2)",
  "( /* a */ (SELECT 1) UNION ALL (SELECT 2)) EXCEPT (SELECT 3)",
  "-- a note\n/* and one more */ SELECT 1",
  "EXPLAIN DELETE FROM t",
  'INFER t WITH {"sample_size": 10}',
  "SELECT COUNT(*), UPPER (t.name), `COUNT`(1) FROM t WHERE t.a IN (1, 2)",
  "SELECT t.a, (t.b) FROM a.b.c AS t JOIN d.e AS u ON (t.id = u.id)",
  "SELECT 'inventory.f(1)', \"default:f(1)\", `a.f` FROM t -- b.f(1)",
  "SELECT [1, 2][0], t.list[(1)] FROM t",
  // A colon between two expressions.
  'SELECT {"n": COUNT(*)}',
  'SELECT {"id": ABS(t.a), "b": {"c": {"d": UPPER(t.e)}}} FROM t',
  'SELECT {"a": [{"b": LOWER(t.c)}, (ABS(1))], "d" : /* e */ META(t).id} FROM t',
  'SELECT {"a:b": ABS(1), "default:f": ABS(1), "default": ABS(1)}',
  "SELECT {'it''s: a': ABS(1), k: ABS(1), t.k: ABS(1), \"a\" || \"b\": ABS(1)} FROM t",
  "SELECT {`a:b`: ABS(1), `default:x`: ABS(1)} FROM t",
  "SELECT [1, 2, 3][0:ABS(t.n)], t.list[t.n:ABS(2)] FROM t",
  "SELECT 1 FROM default:travel.`inventory`.hotel WHERE (a = 1)",
  "SELECT s.name FROM system:keyspaces AS s WHERE UPPER(s.name) = 'A'",
];

const OTHERS = [
  "",
  "  -- nothing",
  "((",
  "INSERT INTO t (KEY, VALUE) VALUES ('a', 1) RETURNING *",
  "UPSERT INTO t SELECT 1",
  "UPDATE t SET a = 1",
  "DELETE FROM t",
  "MERGE INTO t USING u ON KEY u.k WHEN MATCHED THEN DELETE",
  "EXECUTE FUNCTION f()",
  "EXECUTE p",
  "PREPARE p AS SELECT 1",
  "CREATE PRIMARY INDEX ON t",
  "BEGIN WORK",
  "UPDATE STATISTICS t",
  "/* SELECT */ DELETE FROM t",
  "`SELECT` 1",
  "'SELECT' 1",
  "SELECTED 1",
  "; SELECT 1",
  // A function of a user's, which may write.
  "SELECT inventory.f(1)",
  "SELECT default:f(1)",
  "SELECT default:`travel`.`inventory`.`f` (1)",
  "SELECT a . /* b */ f -- c\n (1)",
  "SELECT [inventory.f(1)]",
  "WITH a AS (SELECT inventory.f(1)) SELECT * FROM a",
  "SELECT `default`:f(1)",
  "SELECT Default /* a */ : -- b\n f(1)",
  "SELECT `def\\u0061ult`:f(1)",
  'SELECT {"a": default:f(1)}',
  "SELECT {default:f(1): 2}",
  'SELECT {"a": {"b": [1, inventory.f(1)]}}',
  "SELECT {k:travel.inventory.f(1)} FROM t",
  "SELECT [1, 2][0:default:f(1)]",
  "ADVISE SELECT 1",
];

test.each(READS)("only reads: %s", (statement) => {
  expect(onlyReads(statement)).toBe(true);
});

test.each(OTHERS)("is not known to only read: %s", (statement) => {
  expect(onlyReads(statement)).toBe(false);
});

test("reads a long text of brackets in one pass", () => {
  expect(onlyReads(`SELECT ${"[".repeat(300_000)}`)).toBe(true);
}, 2_000);
