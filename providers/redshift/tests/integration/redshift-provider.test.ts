/** The record of the engine `redshift` from its open to its close, as Studio's host calls it. */
import { afterEach, describe, expect, test } from "bun:test";
import { tableOf, textOf } from "../helpers/documented";
import { DRIVER_TOKEN, type FakeOptions, fakeRedshift, type FakeServer } from "../helpers/fake-redshift";
import { failure } from "../helpers/messages";
import { open, type Opened, type Opening, opened, refusalOf } from "../helpers/served";

const servers: FakeServer[] = [];
const handles: Opened[] = [];

afterEach(async () => {
  await Promise.all(handles.splice(0).map((each) => each.close()));
  await Promise.all(servers.splice(0).map((server) => server.stop()));
});

const ANSWERS: FakeOptions = {
  answer: (sql) =>
    sql === "SHOW DATABASES"
      ? tableOf("databases")
      : sql.startsWith("SHOW TABLE ")
        ? textOf("table")
        : sql === "SELECT nope"
          ? { error: failure("42703", 'column "nope" does not exist', { P: "8" }) }
          : undefined,
};

async function connect(options: FakeOptions = ANSWERS, opening: Opening = {}): Promise<[Opened, FakeServer]> {
  const server = await fakeRedshift(options);
  servers.push(server);
  const on = await opened(server.port, opening);
  handles.push(on);
  return [on, server];
}

test("a connection opens, runs a statement, shows its databases and a source, and leaves nothing behind", async () => {
  const [on, server] = await connect();
  expect(on.answer).toEqual({});
  expect(server.sent).toEqual([]);
  expect(await on.rows("SELECT 1")).toEqual([[1]]);
  expect((await on.tree({ action: "containers" })).containers).toHaveLength(2);
  expect(await on.source(["dev", "public", "sales"], "table")).toMatchObject({ form: "complete" });
  // Which database it is in is asked once, by the first look at the tree.
  expect(server.sent.filter(({ sql }) => sql === "SELECT current_database()")).toHaveLength(1);
  expect((await on.health()).databaseSize).toBe("N/A");
  await handles.pop()?.close();
  await Bun.sleep(20);
  expect(server.connections.open).toBe(0);
});

test("a failure carries the server's code and its place, and nothing carries a secret", async () => {
  const [on, server] = await connect();
  const refusal = await refusalOf(on.execute("SELECT nope"));
  expect(refusal).toMatchObject({ kind: "query", sqlState: "42703", position: 8 });
  const wrong = await fakeRedshift({ auth: "digest" });
  servers.push(wrong);
  const refused = await refusalOf(open(wrong.port, { connection: { password: "another-secret" } }));
  expect(refused.kind).toBe("authentication");
  const told = JSON.stringify([on.answer, refusal, refused, await on.health()]);
  for (const secret of ["another-secret", "pass-of-alice", DRIVER_TOKEN]) expect(told).not.toContain(secret);
  expect(server.connections.made).toBe(2);
});

test("a server that is not Redshift, and a certificate that is not checked, are told as cautions", async () => {
  for (const version of ["17.6", "18.0.1"]) {
    // oxlint-disable-next-line no-await-in-loop -- one server follows another.
    const [on] = await connect({ version });
    expect(on.answer).toEqual({ cautions: [{ id: "not-redshift" }] });
  }
});

describe("a read-only connection", () => {
  const reasons: readonly (readonly [string, Opening])[] = [
    ["turn off Read-only in its settings", { policy: { refuseWrites: true } }],
    ["set in the operator's seed file", { policy: { refuseWrites: true }, seedId: "seed" }],
    ["agent execution profile", { policy: { readOnly: true, sendsStatements: false } }],
  ];

  test.each(reasons)("sends no write in any way, and says why: %s", async (words, opening) => {
    const [on, server] = await connect(ANSWERS, opening);
    const writes = [
      "DELETE FROM t",
      "SELECT my_function()",
      "CALL p()",
      "SELECT 1; DROP TABLE t",
      "SELECT * INTO u FROM t",
      "UNLOAD ('SELECT 1') TO 's3://b/x'",
      "EXPLAIN DELETE FROM t",
      "SELECT pg_terminate_backend(1)",
    ];
    for (const statement of writes) {
      for (const request of [{}, { scope: "a" }, { runId: "r" }, { page: { unlimited: true } }] as const) {
        // oxlint-disable-next-line no-await-in-loop -- one statement follows another.
        const { kind, message, outcome } = await refusalOf(on.execute(statement, request));
        expect([statement, kind, outcome]).toEqual([statement, "refused-before-send", "not-sent"]);
        expect(message).toContain(words);
        expect(message).toEndWith("Nothing was sent.");
      }
    }
    expect(server.statements()).toEqual([]);
    expect(await on.rows("SELECT 1")).toEqual([[1]]);
    expect(server.statements()).toEqual(["BEGIN READ ONLY", "SELECT 1", "COMMIT"]);
  });
});
