/** What each form of a request sends, and what its answer becomes. */
import { describe, expect, test } from "bun:test";
import { encodedRowBytes, type ExecuteAnswer, type PageBound } from "@libredb/provider-sdk/calls";
import type { DynamoRequest, JsonObject } from "../../src/client";
import { runStatement } from "../../src/execute";
import { createPositions } from "../../src/positions";
import { createRuns } from "../../src/runs";

const PAGE: PageBound = { limit: 501, offset: 0 };

/** Runs `statement` against `answers`, one for each request; the last one answers every further request. */
async function answered(statement: string, answers: readonly JsonObject[], { page = PAGE, readOnly = false } = {}) {
  const requests: DynamoRequest[] = [];
  const runs = createRuns();
  const answer = await runStatement({
    send: async (request) => {
      requests.push(request);
      const body = answers[Math.min(requests.length, answers.length) - 1] as JsonObject;
      return { body, bytes: 1 };
    },
    positions: createPositions(),
    run: runs.start("run"),
    readOnly,
    statement,
    page,
  });
  return { requests, answer, running: () => runs.cancel("run") };
}

/** The same, with the rows of the result. */
async function run(...asked: Parameters<typeof answered>) {
  const ran = await answered(...asked);
  return { ...ran, ...(await rowsOf(ran.answer)) };
}

async function rowsOf({ results }: Pick<ExecuteAnswer, "results">) {
  const [source] = results;
  if (source === undefined || results.length !== 1) throw new Error("expected one result");
  const measure = (row: readonly unknown[]) => encodedRowBytes(row.map((cell) => cell ?? null));
  const { rows, done } = await source.next({ maxRows: 1_000, maxBytes: 1_048_576, measure });
  expect(done).toBe(true);
  const end = await source.close();
  return { columns: source.columns.map(({ name }) => name), rows, end, source };
}

const json = (operation: string, body: object = {}) => JSON.stringify({ [operation]: { TableName: "t", ...body } });

describe("one request, one answer", () => {
  test("GetItem is its item, or no row", async () => {
    const found = await run(json("GetItem", { Key: {} }), [{ Item: { id: { S: "a" }, n: { N: "1" } } }]);
    expect(found.requests).toEqual([
      { operation: "GetItem", body: { TableName: "t", Key: {}, ReturnConsumedCapacity: "TOTAL" }, writes: false },
    ]);
    expect(found).toMatchObject({ columns: ["id", "n"], rows: [["a", 1]] });
    expect(found.answer).toMatchObject({ pageApplied: false, warnings: [] });
    // It was whole as the execute answered, so its close says no end.
    expect(found.end).toBeUndefined();
    expect(found.running()).toBe(false);
    expect(await run(json("GetItem"), [{}])).toMatchObject({ columns: [], rows: [] });
  });

  test("a read with a limit of its own is sent once, and says that the table goes on", async () => {
    for (const operation of ["Scan", "Query"]) {
      const answer = {
        Items: [{ a: { S: "x" } }, { b: { S: "y" } }],
        ScannedCount: 2,
        LastEvaluatedKey: { a: { S: "x" } },
      };
      // oxlint-disable-next-line no-await-in-loop -- one operation after the other.
      const read = await run(json(operation, { Limit: 2 }), [answer]);
      expect(read.requests).toHaveLength(1);
      expect(read.requests[0]?.body).toMatchObject({ Limit: 2 });
      expect(read).toMatchObject({
        columns: ["a", "b"],
        rows: [
          ["x", undefined],
          [undefined, "y"],
        ],
      });
      expect(read.source).toMatchObject({ rowCount: 2, sparseRows: true });
      expect(read.answer).toMatchObject({
        pageApplied: false,
        warnings: [{ message: "The table goes on: leave Limit out to page through it." }],
      });
    }
    const whole = await run(json("Scan", { Limit: 2 }), [{ Items: [], ScannedCount: 9 }]);
    expect(whole.answer.warnings).toEqual([{ message: "1 request evaluated 9 items and answered 0." }]);
  });

  test("a document whose number lost digits goes with its text", async () => {
    const { source } = await run(json("GetItem"), [{ Item: { d: { L: [{ N: "9007199254740993" }] } } }]);
    expect([...(source.jsonTexts ?? [])]).toEqual([{ row: 0, column: 0, text: "[9007199254740993]" }]);
    expect((await run(json("GetItem"), [{ Item: { d: { L: [] } } }])).source.jsonTexts).toEqual([]);
  });

  test("the texts of a read that is made batch by batch stand at their rows of the result", async () => {
    const Items = Array.from({ length: 1_500 }, () => ({ d: { L: [{ N: "9007199254740993" }] } }));
    const { answer } = await answered(json("Scan", { Limit: 1_500 }), [{ Items, ScannedCount: 1_500 }]);
    const [source] = answer.results;
    const limit = { maxRows: 5_000, maxBytes: 1_048_576, measure: () => 1 };
    const batches = [await source!.next(limit), await source!.next(limit)];
    expect(batches.map(({ rows, done }) => [rows.length, done])).toEqual([
      [1_000, false],
      [500, true],
    ]);
    expect([...(source!.jsonTexts ?? [])].map(({ row }) => row)).toEqual(Items.map((__, row) => row));
  });
});

describe("a write", () => {
  test.each([
    ["PutItem", json("PutItem", { Item: {} })],
    ["UpdateItem", json("UpdateItem")],
    ["DeleteItem", json("DeleteItem")],
    ["ExecuteStatement", "INSERT INTO t VALUE {'a': 1}"],
    ["ExecuteStatement", "UPDATE t SET a = 1 WHERE id = '1'"],
    ["ExecuteStatement", "delete from t where id = '1'"],
  ])("%s is sent once, as a write, and an answer without an item is Accepted", async (operation, statement) => {
    const { requests, columns, rows, answer } = await run(statement, [{ ConsumedCapacity: { CapacityUnits: 1 } }]);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ operation, writes: true, body: { ReturnConsumedCapacity: "TOTAL" } });
    expect(requests[0]?.body).not.toHaveProperty("Limit");
    expect({ columns, rows }).toEqual({ columns: ["Result"], rows: [["Accepted"]] });
    expect(answer).toMatchObject({ pageApplied: false, warnings: [{ message: "The write used 1 write unit." }] });
  });

  test("the item it was asked to return is a row", async () => {
    const old = { id: { S: "1" } };
    const deleted = await run(json("DeleteItem", { ReturnValues: "ALL_OLD" }), [{ Attributes: old }]);
    expect(deleted).toMatchObject({ columns: ["id"], rows: [["1"]] });
    const partiql = await run("DELETE FROM t WHERE id = '1' RETURNING ALL OLD *", [{ Items: [old] }]);
    expect(partiql).toMatchObject({ columns: ["id"], rows: [["1"]] });
    expect(partiql.requests[0]?.body.Statement).toBe("DELETE FROM t WHERE id = '1' RETURNING ALL OLD *");
    const digits = await run(json("DeleteItem"), [{ Attributes: { d: { L: [{ N: "9007199254740993" }] } } }]);
    expect([...(digits.source.jsonTexts ?? [])]).toEqual([{ row: 0, column: 0, text: "[9007199254740993]" }]);
  });

  test("whose answer cannot be shown is said to be carried out", async () => {
    await expect(run(json("DeleteItem"), [{ Attributes: { a: { X: 1 } } }])).rejects.toMatchObject({
      message:
        "The write was carried out, and what it answered cannot be shown. An attribute holds a number that the server did not write as a text, so digits of it may be lost. Name the attributes to read in ProjectionExpression, or in the SELECT list.",
    });
    await expect(run(json("DeleteItem"), [{ Attributes: 1 }])).rejects.toMatchObject({
      message: expect.stringContaining("may have been carried out"),
    });
  });

  test("is refused on a read-only connection before anything is sent", async () => {
    const requests: unknown[] = [];
    const refused = (statement: string) =>
      runStatement({
        send: async (request) => {
          requests.push(request);
          return { body: {}, bytes: 2 };
        },
        positions: createPositions(),
        run: createRuns().start(undefined),
        readOnly: true,
        statement,
        page: PAGE,
      });
    for (const statement of [
      json("PutItem"),
      json("UpdateItem"),
      json("DeleteItem"),
      "INSERT x",
      "UPDATE x",
      "DELETE x",
    ]) {
      await expect(refused(statement)).rejects.toMatchObject({
        kind: "refused-before-send",
        message: expect.stringContaining("this connection is read-only"),
      });
    }
    await expect(refused("nonsense")).rejects.toMatchObject({ kind: "refused-before-send" });
    await Promise.resolve();
    expect(requests).toEqual([]);
  });
});

describe("a count", () => {
  const COUNT = { Select: "COUNT" };

  test("without a limit goes to the end, and is one row", async () => {
    const counted = await run(json("Scan", COUNT), [
      { Count: 10, ScannedCount: 40, LastEvaluatedKey: { id: { S: "x" } } },
      { Count: 5, ScannedCount: 6 },
    ]);
    expect(counted.requests.map(({ body, continues }) => [body.ExclusiveStartKey, continues])).toEqual([
      [undefined, false],
      [{ id: { S: "x" } }, true],
    ]);
    expect(counted).toMatchObject({ columns: ["Count", "ScannedCount"], rows: [[15, 46]] });
    expect(counted.answer).toMatchObject({
      pageApplied: false,
      warnings: [{ message: "2 requests evaluated 46 items." }],
    });
  });

  test("past 32 requests is said to be no whole count", async () => {
    const answer = { Count: 1, ScannedCount: 1, LastEvaluatedKey: { id: { S: "x" } } };
    const counted = await run(json("Query", COUNT), [answer]);
    expect(counted.requests).toHaveLength(32);
    expect(counted.rows).toEqual([[32, 32]]);
    expect(counted.answer.warnings.map(({ message }) => message)).toEqual([
      "32 requests evaluated 32 items.",
      "This is not the whole count: 32 requests are the most of one run. Narrow KeyConditionExpression.",
    ]);
  });

  test("with a limit is sent once, and says that the table goes on", async () => {
    const answer = { Count: 1, ScannedCount: 5, LastEvaluatedKey: { id: { S: "x" } } };
    const counted = await run(json("Scan", { ...COUNT, Limit: 5 }), [answer]);
    expect(counted.requests).toHaveLength(1);
    expect(counted.rows).toEqual([[1, 5]]);
    expect(counted.answer.warnings).toEqual([{ message: "The table goes on: leave Limit out to count all of it." }]);
  });

  test("an answer that states no count is not DynamoDB's", async () => {
    await expect(run(json("Scan", COUNT), [{}])).rejects.toMatchObject({ kind: "connection" });
  });
});

test("a read without a limit and a SELECT are paged", async () => {
  for (const statement of [json("Scan"), json("Query"), "SELECT * FROM t"]) {
    // oxlint-disable-next-line no-await-in-loop -- one statement after the other.
    const read = await run(statement, [{ Items: [{ id: { S: "a" } }] }]);
    expect(read.requests[0]?.body).toMatchObject({ Limit: 501 });
    expect(read).toMatchObject({ rows: [["a"]], end: { rowCount: 1 } });
    expect(read.answer.pageApplied).toBe(true);
    expect(read.running()).toBe(false);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect((await run(statement, [{}], { page: { unlimited: true } })).answer.pageApplied).toBe(false);
  }
});

test.each([[{ Items: "x" }], [{ Items: [1] }], [{ Items: [[]] }]])(
  "items of another form are not DynamoDB's: %j",
  async (body) => {
    await expect(run(json("Scan"), [body])).rejects.toMatchObject({ kind: "connection" });
  },
);
