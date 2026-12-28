/** One run by its form: what is sent, what is answered and what is said beside it. */
import { describe, expect, test } from "bun:test";
import { runStatement } from "../../src/execute";
import { createPositions } from "../../src/positions";
import { createRuns } from "../../src/runs";
import { rowsOf } from "../helpers/served";
import { refused, scripted } from "../helpers/scripted";

const PAGE = { limit: 501, offset: 0 } as const;
type Replies = Parameters<typeof scripted>[0];

async function run(statement: object, replies: Replies, { readOnly = false } = {}) {
  const { send, requests } = scripted(replies);
  const runs = createRuns();
  const input = { send, positions: createPositions(), run: runs.start("r"), readOnly, page: PAGE };
  const work = runStatement({ ...input, statement: JSON.stringify(statement) });
  const answer = await work.catch((error: Error) => {
    // A run that failed lets go of its name.
    expect(runs.cancel("r")).toBeUndefined();
    throw error;
  });
  return { answer, requests, runs, messages: (answer.warnings ?? []).map(({ message }) => message) };
}
const query = (members: object) => ({ query: { collection: "products", ...members } });
const found = (docs: readonly object[], numFound = docs.length) => ({
  response: { numFound, start: 0, numFoundExact: true, docs },
});

describe("a query with a limit", () => {
  test("is one request, answered whole", async () => {
    const { answer, requests, messages, runs } = await run(query({ limit: 2 }), {
      select: found([{ id: "1" }, { a: 1 }]),
    });
    expect(requests).toEqual([{ route: "select", name: "products", body: '{"query":"*:*","limit":2}' }]);
    expect(answer.pageApplied).toBeFalse();
    expect(await rowsOf(answer as never)).toEqual([{ id: "1" }, { a: 1 }]);
    expect(messages).toEqual([]);
    expect(runs.cancel("r")).toBeUndefined();
  });

  test("says how many more match", async () => {
    const { messages } = await run(query({ limit: 1 }), { select: found([{ id: "1" }], 300_000) });
    expect(messages).toEqual(["300,000 documents match, and this shows 1. Leave limit out to page through them."]);
    const none = await run(query({ limit: 0 }), { select: found([], 1) });
    expect(none.messages).toEqual(["1 document matches, and this shows 0. Leave limit out to page through them."]);
    const last = await run(query({ limit: 5, offset: 9 }), { select: found([{ id: "1" }], 10) });
    expect(last.messages).toEqual([]);
  });

  test("says that an answer is partial, and quotes none of its details", async () => {
    const responseHeader = { status: 0, partialResults: true, partialResultsDetails: "http://10.0.0.5:8983/solr" };
    const { messages } = await run(query({ limit: 1 }), { select: { responseHeader, ...found([{ id: "1" }], 9) } });
    expect(messages).toEqual([
      "The answer is partial: the server stopped the search at its time limit, or a shard did not answer.",
    ]);
  });

  test("joins the highlighting by the key it reads, and goes without where it may not", async () => {
    const select = { ...found([{ id: "1" }]), highlighting: { "1": { name: ["<em>x</em>"] } } };
    const joined = await run(query({ limit: 1 }), { select, uniqueKey: { uniqueKey: "id" } });
    expect(await rowsOf(joined.answer as never)).toEqual([{ id: "1", "[highlighting]": { name: ["<em>x</em>"] } }]);
    const uniqueKey = refused(403, { route: "uniqueKey", name: "products" });
    const alone = await run(query({ limit: 1 }), { select, uniqueKey });
    expect(await rowsOf(alone.answer as never)).toEqual([{ id: "1" }]);
    expect(alone.messages).toEqual([
      "Highlighting is not shown, because the collection's unique key could not be read.",
    ]);
  });

  test.each([
    {},
    found([{ id: "1" }, { id: "2" }]),
    { response: {} },
    { response: { docs: [1] } },
    { response: { docs: {} } },
  ])("an answer without its documents is not Solr's: %j", async (select) => {
    await expect(run(query({ limit: 1 }), { select })).rejects.toThrow("The answer is not one of Solr.");
  });
});

test("a query without a limit is read page by page, and holds its run until it is closed", async () => {
  const { answer, runs } = await run(query({}), {
    uniqueKey: { uniqueKey: "id" },
    select: { ...found([{ id: "1" }]), nextCursorMark: "*" },
  });
  expect(answer.pageApplied).toBeTrue();
  expect(await rowsOf(answer as never)).toEqual([{ id: "1" }]);
  expect(runs.cancel("r")).toBeUndefined();
});

test("facets are a table of their own", async () => {
  const { answer, requests, messages } = await run(query({ facet: { a: "max(price)" } }), {
    select: { ...found([], 9), facets: { count: 9, a: 5 } },
  });
  expect(requests[0]?.body).toBe('{"query":"*:*","facet":{"a":"max(price)"},"limit":0}');
  expect(await rowsOf(answer as never)).toEqual([{ count: 9 }, { "[facet]": "a", value: 5 }]);
  expect(answer.pageApplied).toBeFalse();
  expect(messages).toEqual([]);
});

describe("a write", () => {
  const add = (members: object = {}) => ({
    add: { collection: "products", docs: [{ id: "1" }, { id: "2" }], ...members },
  });
  const UNSEEN =
    'Accepted, and not seen by a search until a commit. Add "commit": true, or run {"commit": {"collection": "products"}}.';

  test.each([
    [add({ commit: true }), { commit: "true" }, 2, []],
    [add({ commitWithin: 5 }), { commitWithin: "5" }, 2, []],
    [add(), {}, 2, [UNSEEN]],
    [{ delete: { collection: "products", ids: ["1"] } }, {}, 1, [UNSEEN]],
    [{ delete: { collection: "products", query: "a:1", commit: true } }, { commit: "true" }, undefined, []],
    [{ commit: { collection: "products" } }, {}, undefined, []],
  ])("%j", async (statement, options, documents, notices) => {
    const { answer, requests, messages } = await run(statement, { update: {} });
    expect(requests).toEqual([expect.objectContaining({ route: "update", name: "products", options })]);
    expect(await rowsOf(answer as never)).toEqual([
      { Result: "Accepted", ...(documents === undefined ? {} : { Documents: documents }) },
    ]);
    expect(messages).toEqual(notices);
  });

  test("is refused on a read-only connection before anything is asked", async () => {
    for (const statement of [add(), { delete: { collection: "a", ids: ["1"] } }, { commit: { collection: "a" } }]) {
      const { send, requests } = scripted({ update: {} });
      const input = { send, positions: createPositions(), run: createRuns().start("r"), readOnly: true, page: PAGE };
      // oxlint-disable-next-line no-await-in-loop -- one write at a time, so a failure names it.
      await expect(runStatement({ ...input, statement: JSON.stringify(statement) })).rejects.toMatchObject({
        kind: "refused-before-send",
      });
      expect(requests).toEqual([]);
    }
  });

  test("refused in the middle says what may have been added", async () => {
    const update = refused(400, { route: "update", name: "products" }, "ERROR: [doc=2] unknown field 'x'");
    await expect(run(add(), { update })).rejects.toThrow(
      "ERROR: [doc=2] unknown field 'x'. The documents before the refused one may have been added.",
    );
    const one = { add: { collection: "products", docs: [{ id: "2" }] } };
    const error = await run(one, { update }).catch((thrown: Error) => thrown);
    expect((error as Error).message).toBe("ERROR: [doc=2] unknown field 'x'.");
  });
});

test("a text that is no request sends nothing", async () => {
  await expect(run({ nothing: 1 }, {})).rejects.toMatchObject({ kind: "refused-before-send" });
});
