/** A query: the request word for word, the rows and the columns, and which failures send it once more. */
import { afterEach, describe, expect, test } from "bun:test";
import { QUERY_SENTENCES } from "../../src/query";
import { type FakePart, type Script, stopServers, table, value } from "../helpers/fake-spanner";
import { nextOf, only, opened, refusalOf, rowsOf } from "../helpers/served";

afterEach(stopServers);

const NUMBERS: Script = { answer: () => table({ n: "INT64" }, [["1"], ["2"], ["3"]]) };

test("the statement goes out in the server's read-only transaction, without its semicolon", async () => {
  const { fake, execute, close } = await opened(NUMBERS);
  expect(await rowsOf(await execute("SELECT n FROM t; -- all"))).toEqual([[1], [2], [3]]);
  const [{ request }] = fake.received as [(typeof fake.received)[number]];
  expect(request).toMatchObject({
    sql: "SELECT n FROM t",
    transaction: { single_use: { read_only: { strong: true } } },
  });
  expect(request.transaction.id).toBeUndefined();
  expect(fake.received.map(({ name }) => name)).toEqual(["ExecuteStreamingSql"]);
  await close();
  expect(fake.sessions.size).toBe(0);
});

test("columns come with an empty result, and a missing or a repeated name is told apart", async () => {
  const fields = ["", "a", "a"].map((name) => ({ name, type: { code: "INT64" } }));
  const { execute } = await opened({ answer: () => [{ metadata: { row_type: { fields } } }] });
  const answer = await execute("SELECT 1, 2 AS a, 3 AS a");
  expect(only(answer).columns.map(({ name }) => name)).toHaveLength(3);
  expect(new Set(only(answer).columns.map(({ name }) => name)).size).toBe(3);
  expect(only(answer).columns[1]).toEqual({ name: "a", type: "INT64" });
  expect(await rowsOf(answer)).toEqual([]);
});

test("a row and a value cut anywhere between the parts come out whole", async () => {
  const type = { row_type: { fields: ["a", "b"].map((name) => ({ name, type: { code: "STRING" } })) } };
  const parts: FakePart[] = [
    { metadata: type, values: [value("x"), value("lo")], chunked_value: true },
    { values: [value("ng ")], chunked_value: true },
    { values: [value("text"), value("y")] },
    { values: [value("z")] },
  ];
  const { execute } = await opened({ answer: () => parts });
  expect(await rowsOf(await execute("SELECT a, b FROM t"))).toEqual([
    ["x", "long text"],
    ["y", "z"],
  ]);
});

test("an answer that ends within a row is a failure", async () => {
  const type = { row_type: { fields: ["a", "b"].map((name) => ({ name, type: { code: "INT64" } })) } };
  const { execute, session } = await opened({ answer: () => [{ metadata: type, values: ["1", "2", "3"].map(value) }] });
  const told = await refusalOf(execute("SELECT a, b FROM t"));
  expect(told).toEqual({ kind: "connection", message: QUERY_SENTENCES.cutShort });
  expect(session.runs.size).toBe(0);
});

describe("a page", () => {
  test("takes its rows, says nothing of the result's length and lets the rest go", async () => {
    const { fake, execute, session } = await opened({
      answer: () => [...table({ n: "INT64" }, [["1"], ["2"], ["3"]]), "hold"],
    });
    const answer = await execute("SELECT n FROM t", { page: { limit: 2, offset: 0 } });
    expect(answer.pageApplied).toBe(true);
    const result = only(answer);
    expect((await nextOf(result)).rows).toEqual([[1], [2]]);
    expect(result.rowCount).toBeUndefined();
    expect((await result.close())?.rowCount).toBeUndefined();
    await Bun.sleep(50);
    expect(fake.count("DeleteSession")).toBe(1);
    expect(fake.cancelled).toBe(1);
    expect(session.runs.size).toBe(0);
  });

  test("that is not full is the whole result, and its length is told", async () => {
    const { execute, fake } = await opened(NUMBERS);
    const result = only(await execute("SELECT n FROM t", { page: { limit: 5, offset: 0 } }));
    expect(result.rowCount).toBe(3);
    await result.close();
    expect(fake.count("DeleteSession")).toBe(0);
  });

  test("that begins later is refused before anything is sent", async () => {
    const { execute, fake } = await opened(NUMBERS);
    const told = await refusalOf(execute("SELECT n FROM t", { page: { limit: 5, offset: 5 } }));
    expect(told.kind).toBe("offset-unsupported");
    expect(fake.received).toEqual([]);
  });
});

test("values for parameters are refused before anything is sent", async () => {
  const { execute, fake } = await opened(NUMBERS);
  expect((await refusalOf(execute("SELECT @a", { params: [1] }))).kind).toBe("refused-before-send");
  expect(fake.received).toEqual([]);
});

describe("a failure before the first part", () => {
  const failing = (status: number, details = "", times = 1): Script => ({
    fate: (name, nth) => (name === "ExecuteStreamingSql" && nth <= times ? { status, details } : undefined),
  });

  test("where Spanner is not reached sends a read once more, and no more than once", async () => {
    const once = await opened(failing(14));
    expect(await rowsOf(await once.execute("SELECT 1"))).toEqual([[1]]);
    expect(once.fake.count("ExecuteStreamingSql")).toBe(2);
    const always = await opened(failing(14, "", 9));
    expect(await refusalOf(always.execute("SELECT 1"))).toEqual({
      kind: "connection",
      message: "The emulator could not be reached.",
    });
    expect(always.fake.count("ExecuteStreamingSql")).toBe(2);
  });

  test("where the session is gone takes another one, once", async () => {
    const { execute, fake } = await opened(failing(5, "Session not found: x"));
    expect(await rowsOf(await execute("SELECT 1"))).toEqual([[1]]);
    expect(fake.count("CreateSession")).toBe(1);
    expect(fake.count("ExecuteStreamingSql")).toBe(2);
  });

  test.each([
    "CALL cancel_query('1')",
    "EXPORT DATA OPTIONS (uri = 'x') AS SELECT 1",
    "SELECT * FROM ML.PREDICT(MODEL m, TABLE t)",
    "SELECT shop.send(1)",
  ])("sends %p once, on a connection that may write", async (statement) => {
    for (const script of [failing(14), failing(5, "Session not found: x")]) {
      // oxlint-disable-next-line no-await-in-loop -- one server after the other.
      const { execute, fake } = await opened(script);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await refusalOf(execute(statement))).kind).toBe("connection");
      expect(fake.count("ExecuteStreamingSql")).toBe(1);
    }
  });

  test("of the text is told with its place and keeps the session", async () => {
    const { execute, fake, session } = await opened(failing(3, "Unrecognized name: nope [at 2:8]\nSELECT nope\n ^"));
    expect(await refusalOf(execute("\nSELECT nope"))).toEqual({
      kind: "query",
      message: "Unrecognized name: nope.",
      position: 9,
    });
    expect(fake.count("DeleteSession")).toBe(0);
    expect(session.runs.size).toBe(0);
  });
});

/** More than the package holds of a result before it answers. */
const LARGE = Array.from({ length: 300 }, () => ["x".repeat(10_000)]);

test("a failure behind the first rows is no repeat, and the rows are said not to be all", async () => {
  const { execute, fake } = await opened({
    answer: () => [...table({ t: "STRING" }, LARGE), { status: 14, details: "gone" }],
  });
  const told = await refusalOf(execute("SELECT n FROM t").then(rowsOf));
  expect(told.message).toBe(`The emulator could not be reached. ${QUERY_SENTENCES.notWhole}`);
  expect(fake.count("ExecuteStreamingSql")).toBe(1);
});

test("a large result is read as it is asked for, whole", async () => {
  const text = "x".repeat(10_000);
  const part = (from: number) =>
    table(
      { n: "INT64", t: "STRING" },
      Array.from({ length: 50 }, (_, at) => [String(from + at), text]),
    );
  const parts = Array.from(
    { length: 20 },
    (_, at) => (at === 0 ? part(0)[0] : { values: part(at * 50)[0]?.values ?? [] }) as FakePart,
  );
  const { execute, fake } = await opened({ answer: () => parts });
  const result = only(await execute("SELECT n, t FROM t"));
  const seen: unknown[] = [];
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- each batch follows the one before it.
    const { rows, done } = await nextOf(result, 7);
    seen.push(...rows.map(([n]) => n));
    if (done) break;
  }
  expect(seen).toEqual(Array.from({ length: 1_000 }, (_, at) => at));
  expect(await result.close()).toEqual({ rowCount: 1_000 });
  expect(fake.count("DeleteSession")).toBe(0);
});
