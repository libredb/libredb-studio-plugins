/** What is shown of the server's tasks, and what of them is named and not shown. */
import { describe, expect, test } from "bun:test";
import { readRequest, type TasksRequest } from "../../src/request";
import { failureOf, readTask, readTasks } from "../../src/tasks";
import { capturedSend, VERSIONS } from "../helpers/captures";
import { scripted } from "../helpers/scripted";
import { rowsOf } from "../helpers/served";

const shows = (text: string) => text;
const request = (members: object) => readRequest(JSON.stringify({ tasks: members })) as TasksRequest;

describe.each(VERSIONS)("the captured tasks of %s", (version) => {
  test("are rows, the newest first, with the reason of one that failed", async () => {
    const { result, notices } = await readTasks(capturedSend(version).send, request({ limit: 2 }), shows);
    expect(result.columns.map(({ name }) => name).slice(0, 4)).toEqual(["uid", "status", "type", "indexUid"]);
    const [failed] = await rowsOf({ results: [result] } as never);
    expect(failed).toMatchObject({
      status: "failed",
      indexUid: "types",
      details: { receivedDocuments: 1, indexedDocuments: 0 },
      error: expect.stringMatching(/^Document identifier .* \(invalid_document_id\)\.$/),
    });
    expect(notices.at(-1)).toBe("Older tasks are not shown. Raise limit, or name statuses, types or indexUids.");
  });

  test("show the details on the list alone, and name the others", async () => {
    const { result, notices } = await readTasks(
      capturedSend(version).send,
      request({ types: ["settingsUpdate"] }),
      shows,
    );
    const rows = await rowsOf({ results: [result] } as never);
    expect(rows.length).toBeGreaterThan(2);
    expect(JSON.stringify(rows)).not.toContain("value-of-the-embedder");
    expect(JSON.stringify(rows)).toContain("filterableAttributes");
    expect(notices[0]).toMatch(/^Details that may hold a credential are not shown: .*embedders.*\.$/);
  });
});

test("a detail nobody knows is named and not shown, and one that says nothing is not named", async () => {
  const tasks = [
    { uid: 1, status: "succeeded", details: { "new\u202e": "value", empty: null, primaryKey: null } },
    { uid: 0 },
  ];
  const { send } = scripted({ tasks: { results: tasks, next: null } });
  const { result, notices } = await readTasks(send, request({}), shows);
  expect(await rowsOf({ results: [result] } as never)).toEqual([
    { uid: 1, status: "succeeded", details: { primaryKey: null }, error: null },
    { uid: 0, details: null, error: null },
  ]);
  expect(notices).toEqual(["Details that may hold a credential are not shown: new\\u202e."]);
});

test("the reason of a task about another service is its code alone", () => {
  const failure = (code: unknown, message: unknown) => failureOf({ error: { code, message } }, shows);
  expect(failure("invalid_document_id", "Wrong id")).toBe("Wrong id (invalid_document_id).");
  expect(failure("internal", "")).toBe("The server gave no reason (internal).");
  expect(failure("Not A Code", "Wrong id.")).toBe("Wrong id.");
  const hidden = "The server's text about another service is not shown";
  expect(failure("vector_embedding_error", "said value")).toBe(`${hidden} (vector_embedding_error).`);
  expect(failure("internal", "while embedding: value")).toBe(`${hidden} (internal).`);
  expect(failure("s3_snapshot_server_error", "value")).toBe(`${hidden} (s3_snapshot_server_error).`);
  expect(failureOf({ error: null }, shows)).toBeUndefined();
  expect(failureOf({ error: { code: "x", message: "value" } }, () => "withheld")).toBe("withheld (x).");
});

test("the reason of a request is shown whatever its index and its documents are called", () => {
  for (const name of ["chats", "embeddings", "network_devices", "remote-jobs", "webhooks"]) {
    const message = `Index \`${name}\`: Attribute \`title\` is not filterable.`;
    expect(failureOf({ error: { code: "invalid_document_filter", message } }, shows)).toBe(
      `Index \`${name}\`: Attribute \`title\` is not filterable (invalid_document_filter).`,
    );
  }
});

test("an answer that is no list of tasks, or no task, is none of Meilisearch", async () => {
  for (const tasks of [{}, { results: [1] }, { results: [{}, {}] }]) {
    // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
    await expect(readTasks(scripted({ tasks }).send, request({ limit: 1 }), shows)).rejects.toThrow("not one of");
  }
  for (const task of [{}, { uid: 8, status: "succeeded" }, { uid: 7, status: "other" }]) {
    // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
    await expect(readTask(scripted({ task }).send, 7, shows)).rejects.toThrow("not one of");
  }
});
