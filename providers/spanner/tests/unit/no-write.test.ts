/**
 * What a read-only connection sends, counted at the server: no transaction that writes, no commit and no change of the
 * schema, whatever is asked of it, and nothing at all for a statement the check refuses.
 */
import { afterEach, expect, test } from "bun:test";
import documented from "../fixtures/documented-statements.json" with { type: "json" };
import { catalogOf } from "../helpers/catalog";
import { stopServers, table } from "../helpers/fake-spanner";
import { callContext, type Engine, opened, rowsOf } from "../helpers/served";

afterEach(stopServers);

const WRITES = ["BeginTransaction", "Commit", "UpdateDatabaseDdl"] as const;

test.each([
  ["spanner", { readOnly: true }],
  ["spanner", { refuseWrites: true }],
  ["spannerpg", { readOnly: true }],
  ["spannerpg", { refuseWrites: true }],
] as const)("%s with %j sends only reads", async (engine: Engine, policy) => {
  const script = catalogOf(engine, (sql) =>
    /INFORMATION_SCHEMA|SPANNER_SYS/i.test(sql) ? undefined : table({ n: "INT64" }, [["1"]]),
  );
  const it = await opened(script, { engine, policy });
  const { impl, session, fake } = it;
  const context = callContext;
  const path = engine === "spanner" ? ["Refs"] : ["public", "refs"];
  await impl.health(session, context());
  await impl.testConnection?.check?.(session, context());
  await impl.objects?.tree?.(session, { action: "count", container: path.slice(0, -1) }, context());
  await impl.objects?.tree?.(session, { action: "describe", path, kind: "table" }, context());
  await impl.objects?.source?.(session, { path, kind: "table" }, context());
  for (const panel of ["overview", "activeSessions", "slowQueries"]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other.
    await Promise.resolve(impl.monitoring?.panel?.(session, { panel } as never, context())).catch(() => undefined);
  }
  const own = fake.received.length;
  const { read, refused } = documented[engine];
  const statements = [...read, ...refused.map(([sql = ""]) => sql)];
  let answered = 0;
  for (const sql of statements) {
    const before = fake.received.length;
    // oxlint-disable-next-line no-await-in-loop -- one after the other, so a statement's requests are counted.
    const rows = await it.execute(sql).then(rowsOf, () => undefined);
    const sent = fake.received.slice(before);
    if (rows === undefined) expect({ sql, sent: sent.length }).toEqual({ sql, sent: 0 });
    else answered += 1;
  }
  expect(own).toBeGreaterThan(5);
  expect(answered).toBe(read.length);
  for (const name of WRITES) expect({ name, count: fake.count(name) }).toEqual({ name, count: 0 });
  for (const { name, request } of fake.received) {
    if (name === "ExecuteStreamingSql") expect(request.transaction?.single_use?.read_only?.strong).toBe(true);
  }
});

test("a connection that may write sends the same texts to the lanes that write", async () => {
  const it = await opened({ looks: 0 });
  await it.execute("UPDATE T SET a = 1 WHERE true").then(rowsOf);
  await it.execute("CREATE TABLE T (a INT64) PRIMARY KEY (a)").then(rowsOf);
  for (const name of WRITES) expect(it.fake.count(name)).toBe(1);
});
