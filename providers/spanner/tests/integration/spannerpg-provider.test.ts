/** The whole record of the PostgreSQL dialect's engine: what differs from GoogleSQL's is its catalog, its texts and its codes. */
import { afterEach, expect, test } from "bun:test";
import record from "../../src/index";
import { catalogOf } from "../helpers/catalog";
import { type Answer, startSpanner, stopServers, table } from "../helpers/fake-spanner";
import { callContext, emulatorAt, openContext, refusalOf, rowsOf } from "../helpers/served";

afterEach(stopServers);
const { impl } = record;

async function connected(answer: (sql: string) => Answer | undefined = () => undefined, policy = {}) {
  const fake = await startSpanner({
    ...catalogOf("spannerpg", (sql) =>
      /database_dialect/.test(sql) ? table({ v: "STRING" }, [["POSTGRESQL"]]) : answer(sql),
    ),
    looks: 0,
  });
  const { handle } = await impl.open(openContext({ engine: "spannerpg", connection: emulatorAt(fake.port), policy }));
  const execute = async (statement: string) => {
    const page = { unlimited: true } as const;
    const answered = await impl.console?.execute(handle as never, { statement, page }, callContext());
    if (answered === undefined) throw new Error("no answer");
    return answered;
  };
  return { fake, handle: handle as never, execute };
}

test("its tree has schemas, and its objects their columns and their source", async () => {
  const { handle } = await connected();
  const tree = (request: object) => impl.objects?.tree?.(handle, request as never, callContext());
  expect(await tree({ action: "containers" })).toMatchObject({ containers: [{ name: "public" }, { name: "sales" }] });
  expect(await tree({ action: "list", container: ["public"], kind: "view" })).toEqual({
    objects: [{ path: ["public", "names"], name: "names", kind: "view" }],
  });
  const source = await impl.objects?.source?.(handle, { path: ["sales", "orders"], kind: "table" }, callContext());
  expect(source?.parts[0]).toMatchObject({
    text: expect.stringMatching(/^CREATE TABLE sales\.orders [^]*CREATE INDEX/),
  });
});

test("NUMERIC keeps every digit, and a fault carries PostgreSQL's code", async () => {
  const numeric = [
    {
      metadata: { row_type: { fields: [{ name: "n", type: { code: "NUMERIC", type_annotation: "PG_NUMERIC" } }] } },
      values: [{ stringValue: "12345678901234567890.10" }],
    },
  ];
  // The status with PostgreSQL's code 42703 in its details.
  const details = Buffer.from(
    "Gl\n(type.googleapis.com/google.rpc.ErrorInfo\u0012@\n\tSQL_ERROR\u0012\u0016spanner.googleapis.com\u001a\u0016\n\rpg_sqlerrcode\u0012\u000542703",
    "latin1",
  );
  const { execute } = await connected((sql) =>
    /nope/.test(sql)
      ? [
          {
            status: 3,
            details: '[ERROR] column "nope" does not exist',
            trailers: { "grpc-status-details-bin": details },
          },
        ]
      : numeric,
  );
  expect(await execute("SELECT n FROM t").then(rowsOf)).toEqual([["12345678901234567890.10"]]);
  expect(await refusalOf(execute("SELECT nope").then(rowsOf))).toMatchObject({
    kind: "query",
    message: 'column "nope" does not exist.',
  });
});

test("a read-only connection refuses what PostgreSQL's dialect can write with", async () => {
  const { fake, execute } = await connected(undefined, { refuseWrites: true });
  const before = fake.received.length;
  for (const statement of [
    "INSERT INTO t (a) VALUES (1)",
    "WITH a AS (INSERT INTO t (a) VALUES (1) RETURNING a) SELECT * FROM a",
    "SELECT nextval('seq')",
    "SELECT spanner.execute_ai('x')",
    "SET a TO b",
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other.
    expect((await refusalOf(execute(statement))).kind).toBe("refused-before-send");
  }
  expect(fake.received).toHaveLength(before);
});

test("a write returns what it says, once it is made", async () => {
  const { fake, execute } = await connected((sql) =>
    /RETURNING/.test(sql) ? table({ a: "INT64" }, [["1"]]) : undefined,
  );
  expect(await execute("INSERT INTO t (a) VALUES (1) RETURNING a").then(rowsOf)).toEqual([[1]]);
  expect(fake.written).toHaveLength(1);
  await impl.health((await connected()).handle, callContext());
});
