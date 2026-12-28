/**
 * A live check of the package against a real Cloudflare D1 database, started by hand:
 *
 *   D1_ACCOUNT_ID=... D1_DATABASE_ID=... D1_API_TOKEN=... bun providers/d1/tests/live/d1-live.ts
 *
 * Give it an empty database of its own. It makes the table `libredb_live_check` and drops it at the end. It prints a
 * line for each check and never a value of the connection, and exits 1 when a check failed.
 */
import { lookup as dnsLookup } from "node:dns";
import type { LookupFunction } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { serve } from "@libredb/provider-sdk/testing";
import record from "../../src/index";
import { ROUNDED_INTEGERS } from "../../src/provider";
import { callContext, openContext, refusalOf, rejection, resultsOf, run } from "../helpers/served";

const TABLE = "libredb_live_check";

function setting(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`Set ${name}: this check needs a real D1 database.`);
  return value;
}

const connection = {
  accountId: setting("D1_ACCOUNT_ID"),
  database: setting("D1_DATABASE_ID"),
  password: setting("D1_API_TOKEN"),
};

let failures = 0;
function check(name: string, actual: unknown, expected: unknown): void {
  const same = isDeepStrictEqual(actual, expected);
  if (!same) failures += 1;
  console.log(same ? `ok    ${name}` : `FAIL  ${name}\n      ${JSON.stringify({ actual, expected })}`);
}

const provider = serve(record);
const socketEgress = { lookup: (): LookupFunction => dnsLookup as unknown as LookupFunction };
const refusedOpen = async (over: Record<string, string>) =>
  refusalOf(await rejection(provider.open({ ...openContext({ ...connection, ...over }), socketEgress }))).kind;

const { handle } = await provider.open({ ...openContext(connection), socketEgress });
const answerOf = async (sql: string) => {
  const answer = await run(provider, handle, sql);
  return { results: await resultsOf(answer), warnings: answer.warnings };
};
const rowsOf = async (sql: string) => (await answerOf(sql)).results.map(({ rows }) => rows);
const refusal = async (sql: string) => refusalOf(await rejection(run(provider, handle, sql)));

try {
  await answerOf(`DROP TABLE IF EXISTS ${TABLE}; CREATE TABLE ${TABLE} (id INTEGER PRIMARY KEY, b BLOB)`);

  const empty = await answerOf(`SELECT * FROM ${TABLE}`);
  check("an empty table keeps its columns", empty.results, [{ fields: ["id", "b"], rows: [], rowCount: 0 }]);

  const written = await answerOf(
    `INSERT INTO ${TABLE} VALUES (1, x'00ff10'), (2, NULL); SELECT count(*) AS n FROM ${TABLE}`,
  );
  check("two statements answer two results, the write counting its rows", written.results, [
    { fields: [], rows: [], rowCount: 2 },
    { fields: ["n"], rows: [[2]], rowCount: 1 },
  ]);
  check("a BLOB is its bytes", await rowsOf(`SELECT b FROM ${TABLE} ORDER BY id`), [
    [[Uint8Array.from([0, 255, 16])], [null]],
  ]);
  check("a repeated column name keeps both values", (await answerOf("SELECT 1 AS a, 2 AS a")).results[0], {
    fields: ["a", "a (2)"],
    rows: [[1, 2]],
    rowCount: 1,
  });

  const undone = await refusal(`INSERT INTO ${TABLE}(id) VALUES (88); INSERT INTO ${TABLE}(id) VALUES (1)`);
  check("a constraint is a query failure in D1's words", undone, {
    kind: "query",
    message:
      "UNIQUE constraint failed: libredb_live_check.id: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_PRIMARYKEY)",
  });
  check("a failed text is undone whole", await rowsOf(`SELECT id FROM ${TABLE} WHERE id = 88`), [[]]);

  await answerOf(`INSERT INTO ${TABLE}(id) VALUES (9007199254740992), (9007199254740993)`);
  const keys = await answerOf(`SELECT id, CAST(id AS TEXT) AS exact FROM ${TABLE} WHERE id > 100 ORDER BY id`);
  check("D1 rounds an integer past 2^53, and CAST reads it exactly", keys.results[0]?.rows, [
    [9_007_199_254_740_992, "9007199254740992"],
    [9_007_199_254_740_992, "9007199254740993"],
  ]);
  check("a rounded integer brings the warning", keys.warnings, [{ message: ROUNDED_INTEGERS }]);

  const trigger = `CREATE TRIGGER ${TABLE}_t AFTER INSERT ON ${TABLE} BEGIN\r\n  UPDATE ${TABLE} SET b = NULL;\r\n  SELECT 1;\r\nEND`;
  check("a trigger body's semicolons stay in one statement", (await rowsOf(`${trigger}; SELECT 5 AS five`))[1], [[5]]);

  for (const sql of [
    "BEGIN",
    "SAVEPOINT s",
    "VACUUM",
    "ATTACH DATABASE 'x' AS y",
    "CREATE TEMP TABLE q (a)",
    "SELECT 1; -- end",
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one session sends one statement at a time
    check(`${sql} is refused`, (await refusal(sql)).kind, "query");
  }

  check("a comment with no semicolon before it is accepted", await rowsOf("SELECT 1 AS n -- end"), [[[1]]]);

  const count = (rows: number) =>
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${rows}) SELECT i FROM n`;
  check("100,000 rows are read whole", (await answerOf(count(100_000))).results[0]?.rows.length, 100_000);
  const many = await refusal(count(1_100_000));
  check(
    "more values than the bound are refused",
    [many.kind, many.message.includes("add a LIMIT")],
    ["database", true],
  );

  const health = await provider.health(handle, { ...callContext(), socketEgress });
  check("health states the database's size", /^\d+(\.\d+)? (KB|MB)$/.test(String(health.databaseSize)), true);

  check("a token nobody issued is refused", await refusedOpen({ password: "x".repeat(40) }), "authentication");
  check(
    "an account that is not the token's is refused",
    await refusedOpen({ accountId: "0".repeat(32) }),
    "authentication",
  );
  const absent = "00000000-0000-4000-8000-000000000000";
  check("a database that is not there is refused", await refusedOpen({ database: absent }), "config");
} finally {
  await answerOf(`DROP TABLE IF EXISTS ${TABLE}`);
  await provider.close(handle, callContext());
}

console.log(failures === 0 ? "all checks passed" : `${failures} check(s) failed`);
process.exitCode = failures === 0 ? 0 : 1;
