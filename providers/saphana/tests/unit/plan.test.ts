/** The estimated plan: written and read on a connection of its own, and rolled back. */
import { afterEach, expect, test } from "bun:test";
import { type HanaServer, startHanaServer } from "../helpers/hana-server";
import { type Opened, type Opening, opened, refusalOf, rowsOf } from "../helpers/served";
import { affected, table } from "../helpers/wire";

const ROLLBACK = 68;
let server: HanaServer;
let on: Opened;
afterEach(async () => {
  await on.close();
  await server.stop();
});

const ROW = ["COLUMN SEARCH", "T.A", "T", 1, 2, "HEX", 1, 0, 1];

async function connect(opening: Opening = {}): Promise<void> {
  server = await startHanaServer({
    answer: ({ text }) => {
      if (text.endsWith("BAD")) return { error: { code: 257, message: "sql syntax error" } };
      return text.startsWith("EXPLAIN") ? [affected(0)] : table([ROW]);
    },
  });
  on = await opened(server.port, opening);
}

test("a statement is explained under a name of its own, its rows are read, and both are rolled back", async () => {
  await connect();
  const { results } = await on.execute("DELETE FROM T", { plan: true });
  expect(results[0]?.columns.map(({ name }) => name).slice(0, 3)).toEqual([
    "OPERATOR_NAME",
    "OPERATOR_DETAILS",
    "TABLE_NAME",
  ]);
  expect(await rowsOf(results[0])).toEqual([ROW]);
  const [explained, read] = server.statements();
  const name = /^EXPLAIN PLAN SET STATEMENT_NAME = '([0-9a-f]{32})' FOR DELETE FROM T$/.exec(explained ?? "")?.[1];
  expect(name).toBeDefined();
  expect(read).toContain(`WHERE STATEMENT_NAME = '${name}' ORDER BY OPERATOR_ID`);
  const own = server.requests.filter(({ connection, type }) => connection === 2 && (type === 2 || type === ROLLBACK));
  expect(own.map(({ type, commits }) => [type, commits])).toEqual([
    [2, false],
    [2, false],
    [ROLLBACK, false],
  ]);
});

test("one that fails has its connection closed", async () => {
  await connect();
  expect((await refusalOf(on.execute("SELECT BAD", { plan: true }))).message).toBe("sql syntax error");
  // oxlint-disable-next-line no-await-in-loop -- each turn looks again.
  while (server.connections.open > 1) await Bun.sleep(1);
});

test("a statement without a plan, and any on a read-only connection, is refused and nothing is sent", async () => {
  await connect({ policy: { refuseWrites: true } });
  expect(on.answer.refine).toEqual({
    explain: null,
    calls: { console: { execute: { honours: ["params"] } } },
  });
  expect((await refusalOf(on.execute("SELECT 1 FROM DUMMY", { plan: true }))).message).toContain(
    "does not honour, so the call was not made",
  );
  await on.close();
  await server.stop();
  await connect();
  expect(on.answer.refine).toBeUndefined();
  expect((await refusalOf(on.execute("CREATE TABLE T (A INTEGER)", { plan: true }))).message).toBe(
    "SAP HANA plans SELECT and statements that change rows. Nothing was sent.",
  );
  expect(server.statements()).toEqual([]);
});
