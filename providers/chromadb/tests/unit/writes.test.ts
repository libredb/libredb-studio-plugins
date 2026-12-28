/** A write and the look before it: what is sent, what is refused, and what the row says. */
import { describe, expect, test } from "bun:test";
import { readRequest } from "../../src/request";
import { writeRecords } from "../../src/writes";
import { refused, scripted, Status } from "../helpers/scripted";

const place = { database: "d", id: "i" };
const RECORDS = '"ids": ["a", "b"], "embeddings": [[1.10], [2]]';
const of = (operation: string, rest = RECORDS) => `{"${operation}": {"collection": "docs", ${rest}}}`;

async function written(text: string, replies: Parameters<typeof scripted>[0]) {
  const request = readRequest(text);
  if ("refusal" in request) throw new Error(request.refusal);
  const server = scripted(replies);
  const answer = writeRecords(server.send, place, request).then(async ({ result, notices }) => {
    const { rows } = await result.next({ maxRows: 10, maxBytes: 10_000, measure: () => 1 });
    return { columns: result.columns.map(({ name }) => name), rows, notices };
  });
  return { answer, server };
}
const there = (...ids: string[]) => ({ ids });

describe("records named by ids", () => {
  test("are looked for first, by their ids alone, and then written with the digits typed", async () => {
    const { answer, server } = await written(of("add"), { get: there(), add: new Status(201, {}) });
    expect(await answer).toEqual({ columns: ["ids"], rows: [[2]], notices: [] });
    expect(server.requests).toEqual([
      { route: "get", ...place, body: '{"ids":["a","b"],"include":[],"limit":2}' },
      { route: "add", ...place, body: '{"ids":["a","b"],"embeddings":[[1.10],[2]]}' },
    ]);
  });

  test("an upsert and a delete say how many were there", async () => {
    for (const [operation, rest] of [
      ["upsert", RECORDS],
      ["delete", '"ids": ["a", "b"]'],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one write at a time, so a failure names its own.
      const { answer } = await written(of(operation, rest), { get: there("b"), [operation]: { deleted: 2 } });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await answer).toEqual({ columns: ["ids", "there_before"], rows: [[2, 1]], notices: [] });
    }
  });

  test("an add of one that is there, and an update of one that is not, are not sent", async () => {
    const add = await written(of("add"), { get: there("b") });
    await expect(add.answer).rejects.toMatchObject({
      kind: "query",
      message:
        "1 of the 2 ids is in the collection already, and add makes new records only. Use upsert to replace them. Nothing was written.",
    });
    expect(add.server.routes()).toEqual(["get"]);
    const update = await written(of("update"), { get: there("a") });
    await expect(update.answer).rejects.toMatchObject({
      kind: "query",
      message:
        "1 of the 2 ids is not in the collection, and update changes only records that are there. Use upsert to add them. Nothing was written.",
    });
    expect(update.server.routes()).toEqual(["get"]);
  });

  test("one id alone is told of as one, and several as several", async () => {
    const one = '"ids": ["a"], "documents": ["x"], "embeddings": [[1]]';
    for (const [operation, rest, held, sentence] of [
      ["add", one, there("a"), "The id is in the collection already, and add makes new records only."],
      ["update", one, there(), "The id is not in the collection, and update changes only records that are there."],
      ["add", RECORDS, there("a", "b"), "2 of the 2 ids are in the collection already,"],
      ["update", RECORDS, there(), "2 of the 2 ids are not in the collection,"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one write at a time, so a failure names its own.
      const { answer } = await written(of(operation, rest), { get: held });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await expect(answer).rejects.toThrow(sentence);
    }
  });

  test.each(["{}", "null", "true"])("any success is one: %s", async (body) => {
    const { answer } = await written(of("update"), { get: there("a", "b"), update: body });
    expect((await answer).rows).toEqual([[2]]);
  });
});

describe("a delete by a filter", () => {
  const byFilter = of("delete", '"where": {"k": 1}');

  test("is one request, and shows what the server counted", async () => {
    const { answer, server } = await written(byFilter, { delete: { deleted: 3 } });
    expect(await answer).toEqual({ columns: ["deleted"], rows: [[3]], notices: [] });
    expect(server.requests).toEqual([{ route: "delete", ...place, body: '{"where":{"k":1}}' }]);
    const both = await written(of("delete", '"ids": ["a"], "where_document": {"$contains": "x"}'), { delete: {} });
    await both.answer;
    expect(both.server.routes()).toEqual(["delete"]);
  });

  test("a server that counts nothing is said to", async () => {
    const { answer } = await written(byFilter, { delete: {} });
    expect(await answer).toEqual({
      columns: ["deleted"],
      rows: [[null]],
      notices: ["This server does not say how many records it deleted."],
    });
  });
});

test("a failure of the server leaves the write unsure, and it is not sent again", async () => {
  const broken = refused(500, "InternalError", "broken", { route: "add", ...place });
  const { answer, server } = await written(of("add"), { get: there(), add: broken });
  await expect(answer).rejects.toMatchObject({
    kind: "database",
    message: "broken. The write may have been carried out. Read the records before you send it again.",
  });
  expect(server.routes()).toEqual(["get", "add"]);
});
