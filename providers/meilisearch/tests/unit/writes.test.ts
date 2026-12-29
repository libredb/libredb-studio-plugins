/** A write: the look before it, the one request, the task followed to its end, and what a stop, a failure or time makes of it. */
import { describe, expect, test } from "bun:test";
import { sessionClosed } from "../../src/errors";
import type { MeilisearchRequest } from "../../src/routes";
import { readRequest, type WriteRequest } from "../../src/request";
import { writeDocuments } from "../../src/writes";
import { NO_INDEX, NOT_ALLOWED, refused, scripted } from "../helpers/scripted";
import { rowsOf } from "../helpers/served";

const ADD = { add: { index: "movies", documents: [{ id: 1 }, { id: 2 }] } };
const UPDATE = { update: { index: "movies", documents: [{ id: "a" }] } };
const DELETE = { delete: { index: "movies", ids: ["a", 2] } };
const DELETE_FILTER = { delete: { index: "movies", filter: "n = 1" } };
const INDEX = { uid: "movies", primaryKey: "id" };
const ACCEPTED = { taskUid: 7, status: "enqueued" };
const task = (status: string, more: object = {}) => ({ uid: 7, status, details: {}, duration: null, ...more });
const DONE = task("succeeded", { details: { receivedDocuments: 2, indexedDocuments: 2 }, duration: "PT0.01S" });

interface Options {
  readonly waitMs?: number;
  readonly stop?: AbortSignal;
}

function write(statement: object, replies: Parameters<typeof scripted>[0], options: Options = {}) {
  const server = scripted({ index: INDEX, add: ACCEPTED, update: ACCEPTED, deleteIds: ACCEPTED, ...replies });
  const { waitMs = 2_000, stop = new AbortController().signal } = options;
  const shows = (text: string) => text;
  const input = { send: server.send, after: () => server.send, stop, waitMs, shows };
  const answer = writeDocuments(input, readRequest(JSON.stringify(statement)) as WriteRequest).then(
    async ({ result, notices }) => ({ rows: await rowsOf({ results: [result] } as never), notices }),
  );
  return { answer, server };
}

/** Answers `states` one after the other, and the last one from then on. */
const inTurn = (...states: readonly unknown[]) => {
  let at = 0;
  return () => {
    const state = states[Math.min(at, states.length - 1)];
    at += 1;
    return state;
  };
};

describe("a write that is carried out", () => {
  test("is one request behind a look at the index, and the row says what the task did", async () => {
    const { answer, server } = write(ADD, { task: inTurn(task("enqueued"), task("processing"), DONE) });
    expect(await answer).toEqual({
      rows: [{ task: 7, status: "succeeded", received: 2, indexed: 2, duration: "PT0.01S" }],
      notices: [],
    });
    expect(server.routes()).toEqual(["index", "add", "task", "task", "task"]);
    expect(server.requests[1]).toEqual({ route: "add", index: "movies", body: '[{"id":1},{"id":2}]' });
  });

  test.each([
    [DELETE, "deleteIds", '["a",2]', { providedIds: 2, deletedDocuments: 1 }, { provided: 2, deleted: 1 }],
    [DELETE_FILTER, "deleteFilter", '{"filter":"n = 1"}', { deletedDocuments: 5 }, { deleted: 5 }],
    [UPDATE, "update", '[{"id":"a"}]', { receivedDocuments: 1 }, { received: 1, indexed: null }],
  ] as const)("%j is sent as %s", async (statement, route, body, details, figures) => {
    const { answer, server } = write(statement, { [route]: ACCEPTED, task: task("succeeded", { details }) });
    expect((await answer).rows).toEqual([{ task: 7, status: "succeeded", ...figures, duration: null }]);
    expect(server.requests[1]).toEqual({ route, index: "movies", body });
  });
});

describe("the look before it", () => {
  test("an index that is not there is never made by a write", async () => {
    for (const statement of [ADD, UPDATE]) {
      const { answer, server } = write(statement, { index: NO_INDEX() });
      // oxlint-disable-next-line no-await-in-loop -- one write at a time, so a failure names its own.
      await expect(answer).rejects.toMatchObject({
        kind: "query",
        message: expect.stringMatching(
          /^The index "movies" does not exist, and (add|update) would make it\. Check the name\. Nothing was written\.$/,
        ),
      });
      expect(server.routes()).toEqual(["index"]);
    }
    const { answer, server } = write(DELETE, { index: NO_INDEX() });
    await expect(answer).rejects.toThrow('The index "movies" does not exist.');
    expect(server.routes()).toEqual(["index"]);
  });

  test("a key that may not look says so beside the row, and for a delete there is nothing to say", async () => {
    const { answer } = write(ADD, { index: NOT_ALLOWED(), task: DONE });
    expect((await answer).notices).toEqual([
      'This key may not look at indexes, so it is not known whether "movies" was there before.',
    ]);
    expect((await write(DELETE, { index: NOT_ALLOWED(), task: task("succeeded") }).answer).notices).toEqual([]);
  });

  test("documents whose ids the index cannot take are not sent", async () => {
    const wrong = { add: { index: "movies", documents: [{ id: 1 }, { name: "x" }] } };
    const { answer, server } = write(wrong, {});
    await expect(answer).rejects.toMatchObject({
      kind: "query",
      message: expect.stringContaining("Nothing was written."),
    });
    expect(server.routes()).toEqual(["index"]);
    // An index without a key gets one from its first documents, by the server's own rule.
    expect((await write(wrong, { index: { primaryKey: null }, task: DONE }).answer).rows).toHaveLength(1);
  });

  test("an answer that is none of the server's, or another failure, ends the write", async () => {
    await expect(write(ADD, { index: { primaryKey: 5 } }).answer).rejects.toThrow("not one of Meilisearch");
    const { answer, server } = write(ADD, { index: refused(500, "internal", "broken") });
    await expect(answer).rejects.toMatchObject({ kind: "database" });
    expect(server.routes()).toEqual(["index"]);
  });
});

describe("a task that is not carried out", () => {
  test("failed says why, that nothing was stored and which task it was", async () => {
    const error = { message: "Document identifier `a b` is invalid", code: "invalid_document_id" };
    await expect(write(ADD, { task: task("failed", { error }) }).answer).rejects.toMatchObject({
      kind: "query",
      message: "Document identifier `a b` is invalid (invalid_document_id). Nothing of it was stored (task 7).",
    });
    await expect(write(DELETE, { task: task("failed") }).answer).rejects.toThrow(
      "The task failed. Nothing was deleted (task 7).",
    );
  });

  test("cancelled by another client is told as that, and no cancel is sent", async () => {
    const { answer, server } = write(ADD, { task: task("canceled") });
    await expect(answer).rejects.toMatchObject({
      kind: "cancelled",
      message: "Another client cancelled task 7. Nothing of it was stored.",
    });
    expect(server.routes()).not.toContain("cancelTask");
  });
});

describe("a task whose end is not seen", () => {
  test.each([
    ["is not over in time", task("processing"), "processing", "is not over yet"],
    ["could not be read", refused(500, "internal", "broken"), "enqueued", "could not be read"],
  ])("%s: the row says how it stands, and nothing is cancelled", async (_what, reply, status, sentence) => {
    const { answer, server } = write(ADD, { task: reply }, { waitMs: 60 });
    const { rows, notices } = await answer;
    expect(rows).toEqual([{ task: 7, status, received: null, indexed: null, duration: null }]);
    expect(notices).toEqual([expect.stringContaining(sentence)]);
    expect(notices[0]).toEndWith('Ask for it with {"tasks": {"uids": [7]}}.');
    expect(server.routes()).not.toContain("cancelTask");
  });

  test("a look that failed once is followed by another", async () => {
    const { answer } = write(ADD, { task: inTurn(refused(503, "busy", "busy"), DONE) });
    expect(await answer).toMatchObject({ rows: [{ status: "succeeded" }], notices: [] });
  });

  test("a session that was closed meanwhile is not waited for", async () => {
    const { answer, server } = write(ADD, { task: sessionClosed() }, { waitMs: 5_000 });
    expect((await answer).notices).toEqual([expect.stringContaining("Task 7 could not be read")]);
    expect(server.routes()).toEqual(["index", "add", "task"]);
  });

  test("a key that may not read tasks is told so at once", async () => {
    const { answer, server } = write(ADD, { task: NOT_ALLOWED() });
    expect((await answer).notices).toEqual(["This key may not read tasks, so what became of task 7 is not known."]);
    expect(server.routes()).toEqual(["index", "add", "task"]);
  });

  test.each([{}, { taskUid: -1 }, { taskUid: 1.5 }, { taskUid: "7" }])(
    "an answer that names no task leaves the write unsure: %j",
    async (add) => {
      await expect(write(ADD, { add }).answer).rejects.toMatchObject({
        kind: "database",
        message: "The write may have been carried out. Look at the tasks before you send it again.",
      });
    },
  );
});

describe("a stop", () => {
  /** A run that is stopped as the task is looked at the first time. */
  function stopped(statement: object, cancelTask: unknown, behind: unknown) {
    const stop = new AbortController();
    let looks = 0;
    const reply = (_: MeilisearchRequest) => {
      looks += 1;
      if (looks > 1) return behind;
      stop.abort();
      return task("processing");
    };
    return write(statement, { cancelTask, task: reply }, { stop: stop.signal });
  }

  test("asks once that the task be cancelled, and says so where it was", async () => {
    const { answer, server } = stopped(ADD, {}, task("canceled"));
    await expect(answer).rejects.toMatchObject({
      kind: "cancelled",
      message: "Task 7 was cancelled. Nothing of it was stored.",
    });
    expect(server.routes()).toEqual(["index", "add", "task", "cancelTask", "task"]);
    expect(server.requests[3]).toEqual({ route: "cancelTask", params: { uids: "7" } });
    await expect(stopped(DELETE, {}, task("canceled")).answer).rejects.toThrow(
      "Task 7 was cancelled. Nothing was deleted.",
    );
  });

  test("that comes too late answers what was carried out", async () => {
    const { answer, server } = stopped(ADD, {}, DONE);
    expect(await answer).toMatchObject({ rows: [{ status: "succeeded", indexed: 2 }], notices: [] });
    expect(server.routes().filter((route) => route === "cancelTask")).toHaveLength(1);
  });

  test("of a run that was stopped as its answer came looks at the task only behind the cancel", async () => {
    const stop = new AbortController();
    const add = () => (stop.abort(), ACCEPTED);
    const { answer, server } = write(ADD, { add, cancelTask: {}, task: task("canceled") }, { stop: stop.signal });
    await expect(answer).rejects.toMatchObject({ kind: "cancelled" });
    expect(server.routes()).toEqual(["index", "add", "cancelTask", "task"]);
  });

  test("whose cancel failed still says what became of the task", async () => {
    const { answer } = stopped(ADD, refused(500, "internal", "broken"), DONE);
    expect((await answer).rows).toHaveLength(1);
  });

  test("a key that may not cancel is told so, once the task was looked at", async () => {
    const { answer, server } = stopped(ADD, NOT_ALLOWED(), task("processing"));
    await expect(answer).rejects.toMatchObject({
      kind: "cancelled",
      message: "This key may not cancel tasks, so task 7 may still be carried out.",
    });
    expect(server.routes()).toEqual(["index", "add", "task", "cancelTask", "task"]);
    expect((await stopped(ADD, NOT_ALLOWED(), DONE).answer).rows).toHaveLength(1);
  });
});
