/** The whole record of GoogleSQL's engine, as the package's entry exports it, over a server of this process. */
import { afterEach, expect, test } from "bun:test";
import { checkProviderModule } from "@libredb/provider-sdk/calls";
import record from "../../src/index";
import { catalogOf } from "../helpers/catalog";
import { type FakeSpanner, type Script, startSpanner, stopServers, table } from "../helpers/fake-spanner";
import { callContext, emulatorAt, nextOf, only, openContext, refusalOf, rowsOf } from "../helpers/served";

afterEach(stopServers);
const { impl } = record;

const ROWS = table({ id: "INT64", name: "STRING" }, [
  ["9223372036854775807", "a"],
  ["2", null],
  ["3", "c"],
]);
async function connected(script: Script = {}, policy = {}): Promise<{ fake: FakeSpanner; handle: never }> {
  const fake = await startSpanner({
    ...catalogOf("spanner", (sql) => {
      if (/database_dialect/.test(sql)) return table({ v: "STRING" }, [["GOOGLE_STANDARD_SQL"]]);
      return /^\s*SELECT id/i.test(sql) ? ROWS : undefined;
    }),
    looks: 1,
    ...script,
  });
  const { handle } = await impl.open(openContext({ connection: emulatorAt(fake.port), policy }));
  return { fake, handle: handle as never };
}
const execute = async (handle: never, statement: string, request: object = {}) => {
  const answer = await impl.console?.execute(
    handle,
    { statement, page: { unlimited: true }, ...request } as never,
    callContext(),
  );
  if (answer === undefined) throw new Error("no answer");
  return answer;
};

test("the entry is a provider module the SDK takes", () => {
  expect(checkProviderModule(record)).toEqual([]);
});

test("a connection is opened, checked, read page by page, and closed without a trace", async () => {
  const { fake, handle } = await connected();
  expect(await impl.testConnection?.check?.(handle, callContext())).toEqual({
    cautions: [{ id: "emulator", text: expect.stringContaining("emulator") }],
  });
  expect((await impl.health(handle, callContext())).description).toBe("Spanner emulator");
  const answer = await execute(handle, "SELECT id, name FROM T", { page: { limit: 2, offset: 0 } });
  const result = only(answer);
  expect(result.columns.map(({ name }) => name)).toEqual(["id", "name"]);
  const batch = await nextOf(result);
  expect(batch.rows.slice(0, 2)).toEqual([
    [BigInt("9223372036854775807"), "a"],
    [2, null],
  ]);
  await result.close();
  await impl.close(handle, callContext() as never);
  expect(fake.sessions.size).toBe(0);
  expect(fake.open).toBe(0);
});

test("a write is made once and a change of the schema is waited for", async () => {
  const { fake, handle } = await connected();
  const written = only(await execute(handle, "UPDATE T SET a = 1 WHERE true"));
  expect(written.rowCount).toBe(1);
  await written.close();
  await execute(handle, "CREATE TABLE T (a INT64) PRIMARY KEY (a)").then(rowsOf);
  expect(fake.written).toEqual(["UPDATE T SET a = 1 WHERE true"]);
  expect([...fake.changes.values()].map(({ statement, done }) => [statement, done])).toEqual([
    ["CREATE TABLE T (a INT64) PRIMARY KEY (a)", true],
  ]);
});

test("a read-only connection refuses a write before it is sent, and reads", async () => {
  const { fake, handle } = await connected({}, { readOnly: true });
  const before = fake.received.length;
  for (const statement of ["DELETE FROM T WHERE true", "DROP TABLE T", "CALL cancel_query('1')"]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other.
    expect((await refusalOf(execute(handle, statement))).kind).toBe("refused-before-send");
  }
  expect(fake.received).toHaveLength(before);
  expect(await execute(handle, "SELECT id FROM T").then(rowsOf)).toHaveLength(3);
});

test("the tree, an object and its source", async () => {
  const { handle } = await connected();
  const tree = (request: object) => impl.objects?.tree?.(handle, request as never, callContext());
  expect(await tree({ action: "count", container: [] })).toMatchObject({ counts: { table: { count: 5 } } });
  expect(await tree({ action: "describe", path: ["Albums"], kind: "table" })).toMatchObject({
    detail: { indexes: [{ name: "AlbumsByTitle" }, { name: "PRIMARY_KEY", constraint: "primary-key" }] },
  });
  const source = await impl.objects?.source?.(handle, { path: ["Names"], kind: "view" }, callContext());
  expect(source?.parts[0]).toMatchObject({ text: expect.stringMatching(/^CREATE VIEW Names/) });
});

test("a cancel ends the run it names", async () => {
  const { fake, handle } = await connected({
    answer: (sql) =>
      /database_dialect/.test(sql) ? table({ v: "STRING" }, [["GOOGLE_STANDARD_SQL"]]) : [...ROWS, "hold"],
  });
  const reading = refusalOf(execute(handle, "SELECT id FROM T", { runId: "run" }).then(rowsOf));
  await Bun.sleep(50);
  expect(await impl.console?.cancel?.(handle, { runId: "run" } as never, callContext())).toEqual({ cancelled: true });
  expect((await reading).kind).toBe("cancelled");
  expect(fake.sessions.size).toBe(0);
});
