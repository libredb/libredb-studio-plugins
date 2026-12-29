/** The read-only connection: what it sends, and that whatever else is typed on it reaches no server. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { EFFECTS } from "../../src/functions";
import { type FakeServer, fakeServer, LISTS_FUNCTIONS, table } from "../helpers/fake-server";
import { callContext, type Handle, openContext, refusalOf, run, served } from "../helpers/served";

const provider = served();
let server: FakeServer;
beforeAll(async () => {
  server = await fakeServer();
});
beforeEach(() => {
  server.requests.length = 0;
});
afterAll(() => server.close());

const WRITES = [
  ...[
    "INSERT INTO t VALUES (1)",
    "UPDATE t SET a = 1",
    "DELETE FROM t",
    "REPLACE INTO t VALUES (1)",
    "/**/DELETE FROM t",
  ],
  ...["CREATE TABLE a(b)", "DROP TABLE t", "ALTER TABLE t ADD b", "ANALYZE", "REINDEX", "VACUUM"],
  ...["WITH a AS (SELECT 1) INSERT INTO t SELECT * FROM a", "WITH a(b) AS (SELECT 1) UPDATE t SET a = 1"],
  ...["PRAGMA user_version = 1", "PRAGMA application_id(1)"],
];

describe.each([[{ refuseWrites: true }], [{ readOnly: true, sendsStatements: false }]])(
  "a connection opened with %j",
  (policy) => {
    let handle: Handle;
    beforeAll(async () => {
      ({ handle } = await provider.open(openContext(server.port, { policy })));
    });
    afterAll(() => provider.close(handle, callContext()));
    const refused = (statement: string) => refusalOf(run(provider, handle, statement));

    test("refuses a write by its verb", async () => {
      for (const statement of WRITES) {
        // oxlint-disable-next-line no-await-in-loop -- one after the other.
        expect(await refused(statement)).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
      }
      expect((await refused("WITH a AS (SELECT 1) DELETE FROM t")).message).toBe(
        "DELETE is not a read, and this connection is read-only: turn off Read-only in its settings to run it. Nothing was sent.",
      );
      const reindex = provider.maintenance?.run?.(handle, { operation: "reindex" }, callContext());
      expect((await refusalOf(reindex)).message).toStartWith("REINDEX is not a read");
      expect(server.requests).toEqual([]);
    });

    test("refuses a function that acts on the server, in any quotes and under an EXPLAIN", async () => {
      const texts = [...EFFECTS].flatMap((name) => [
        `SELECT ${name}('a')`,
        `SELECT "${name.toUpperCase()}" /* a */ ('a')`,
        `SELECT * FROM t WHERE [${name}](1)`,
        `EXPLAIN QUERY PLAN SELECT \`${name}\`(1)`,
      ]);
      for (const text of texts) {
        // oxlint-disable-next-line no-await-in-loop -- one after the other.
        expect((await refused(text)).message).toMatch(/^This text calls \w+, which acts on the server/);
      }
      expect(server.requests).toEqual([]);
    });

    test("sends a read, and asks for the names of the functions once", async () => {
      expect((await run(provider, handle, "SELECT 1;")).rows).toEqual([[1]]);
      expect((await run(provider, handle, "SELECT 1")).rows).toEqual([[1]]);
      expect(server.requests.map(({ path }) => path)).toEqual(["/db/query", "/db/query", "/db/query"]);
      expect(server.sent()).toEqual([LISTS_FUNCTIONS, "SELECT 1", "SELECT 1"]);
      // A name with an effect that is not called is a name.
      expect(await refused("SELECT optimize FROM t")).toMatchObject({ kind: "query" });
    });
  },
);

describe("a function this package does not know", () => {
  const names = (...list: unknown[]) =>
    table(
      ["name text"],
      list.map((name) => [name]),
    );
  async function opened(listed: object): Promise<Handle> {
    server.results.set(LISTS_FUNCTIONS, listed);
    return (await provider.open(openContext(server.port, { policy: { refuseWrites: true } }))).handle;
  }

  test("is refused wherever its name stands, and named without its control characters", async () => {
    const handle = await opened(names("abs", "Wipe", "do\nit", "pragma_table_info"));
    for (const text of ["SELECT wipe()", "SELECT 1 FROM WIPE", 'SELECT "wipe"(1)', "SELECT 1 wipe 2"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect((await refusalOf(run(provider, handle, text))).message).toStartWith("This text names wipe, which");
    }
    expect((await refusalOf(run(provider, handle, 'SELECT "do\nit"()'))).message).not.toContain("\n");
    expect((await run(provider, handle, "SELECT 1")).rows).toEqual([[1]]);
    await provider.close(handle, callContext());
  });

  test("lets nothing run where the names cannot be read, and is asked for again", async () => {
    const handle = await opened({ error: "database is locked" });
    expect(await refusalOf(run(provider, handle, "SELECT 1"))).toEqual({
      kind: "query",
      message:
        "The names of the server's functions could not be read, so nothing runs on this read-only connection. database is locked.",
    });
    for (const wrong of [names(), names(1), names(...Array.from({ length: 5_001 }, (_, at) => `f${at}`))]) {
      server.results.set(LISTS_FUNCTIONS, wrong);
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect((await refusalOf(run(provider, handle, "SELECT 1"))).message).toContain("not one of rqlite");
    }
    expect(server.sent()).not.toContain("SELECT 1");
    server.results.set(LISTS_FUNCTIONS, names("abs"));
    expect((await run(provider, handle, "SELECT 1")).rows).toEqual([[1]]);
    await provider.close(handle, callContext());
  });
});
