/** One run by its operation: what is sent, what is answered and what is said beside it. */
import { describe, expect, test } from "bun:test";
import type { PageBound } from "@libredb/provider-sdk/calls";
import { MeilisearchError } from "../../src/errors";
import { runStatement } from "../../src/execute";
import { createPositions } from "../../src/positions";
import { createRuns } from "../../src/runs";
import { NOT_ALLOWED, scripted } from "../helpers/scripted";
import { rowsOf } from "../helpers/served";

type Replies = Parameters<typeof scripted>[0];
const PAGE = { limit: 501, offset: 0 } as const;

async function run(
  statement: object,
  replies: Replies,
  { readOnly = false, page = PAGE as PageBound }: { readonly readOnly?: boolean; readonly page?: PageBound } = {},
) {
  const { send, requests, bodies } = scripted(replies);
  const runs = createRuns();
  const work = runStatement({
    send,
    after: () => send,
    stop: new AbortController().signal,
    waitMs: 1_000,
    shows: (text) => text,
    positions: createPositions(),
    run: runs.start("r"),
    readOnly,
    page,
    statement: JSON.stringify(statement),
  });
  const answer = await work.catch((error: Error) => {
    // A run that failed lets go of its name.
    expect(runs.cancel("r")).toBeFalse();
    throw error;
  });
  const messages = (answer.warnings ?? []).map(({ message }) => message);
  return { answer, requests, bodies: bodies(), runs, messages };
}
const documents = (members: object) => ({ documents: { index: "movies", ...members } });
const search = (members: object) => ({ search: { index: "movies", ...members } });
const INDEX = { uid: "movies", primaryKey: "id", updatedAt: "now" };
const results = (list: readonly object[]) => ({ results: list, offset: 0, limit: 20, total: list.length });
const hits = (list: readonly object[], estimatedTotalHits = list.length, more: object = {}) => ({
  hits: list,
  estimatedTotalHits,
  ...more,
});

describe("documents by their ids", () => {
  test("are one answer, whose missing ones are counted by the distinct ids", async () => {
    const { answer, bodies, messages, runs } = await run(documents({ ids: [7, "7", "a", "b"], fields: ["id"] }), {
      fetch: results([{ id: 7 }, { id: "a" }]),
    });
    expect(bodies).toEqual([{ ids: [7, "7", "a", "b"], fields: ["id"], limit: 3 }]);
    expect(messages).toEqual(["1 of the 3 ids are not in the index."]);
    expect(answer.pageApplied).toBeFalse();
    expect(await rowsOf(answer as never)).toEqual([{ id: 7 }, { id: "a" }]);
    expect(runs.cancel("r")).toBeFalse();
  });

  test("with a filter may be there all the same, and an exact number is sent as it was typed", async () => {
    const { messages, requests } = await run(documents({ ids: ["a"], filter: "n = 9007199254740993" }), {
      fetch: results([]),
    });
    expect(messages).toEqual([
      "A filter compares numbers as doubles, so numbers near 9007199254740993 match as well.",
      "1 of the 1 ids are not in the index or do not match the filter.",
    ]);
    expect(requests[0]?.body).toBe('{"filter":"n = 9007199254740993","ids":["a"],"limit":1}');
  });

  test("that are too large together say what to ask for", async () => {
    const fetch = new MeilisearchError("byte-budget-refusal", "The answer is too large.");
    await expect(run(documents({ ids: [1] }), { fetch })).rejects.toMatchObject({
      kind: "byte-budget-refusal",
      message: "The answer is too large. Name fewer ids, or the fields to read in fields.",
    });
    await expect(run(documents({ ids: [1] }), { fetch: new Error("defect") })).rejects.toThrow("defect");
  });
});

describe("documents that match", () => {
  test("say what their filter compares, and apply the page", async () => {
    const { answer, messages, bodies } = await run(documents({ filter: "n = 9007199254740993", limit: 5 }), {
      index: INDEX,
      fetch: results([{ id: 1 }]),
    });
    expect(messages).toHaveLength(1);
    expect(answer.pageApplied).toBeTrue();
    expect(bodies[1]).toEqual({ filter: "n = 9007199254740993", offset: 0, limit: 5 });
    await answer.results[0]?.close();
    const all = await run(documents({}), { index: INDEX, fetch: results([]) }, { page: { unlimited: true } });
    expect(all.answer.pageApplied).toBeFalse();
  });

  test("are read in one answer where the key may not look at the index, or say what to write", async () => {
    const list = Array.from({ length: 30 }, (_, id) => ({ id }));
    const { answer, bodies } = await run(
      documents({ limit: 30, offset: 2 }),
      { index: NOT_ALLOWED(), fetch: results(list) },
      { page: { limit: 10, offset: 0 } },
    );
    expect(bodies[1]).toEqual({ offset: 2, limit: 30 });
    expect(await rowsOf(answer as never)).toHaveLength(10);
    for (const members of [{}, { limit: 501 }]) {
      // oxlint-disable-next-line no-await-in-loop -- one refusal after the other.
      await expect(run(documents(members), { index: NOT_ALLOWED() })).rejects.toMatchObject({
        kind: "permission",
        message: expect.stringContaining("Write a limit of at most 500."),
      });
    }
    const tooLarge = new MeilisearchError("byte-budget-refusal", "too large");
    await expect(run(documents({ limit: 30 }), { index: NOT_ALLOWED(), fetch: tooLarge })).rejects.toThrow(
      "Name the fields to read in fields.",
    );
    await expect(run(documents({ limit: 30 }), { index: NOT_ALLOWED(), fetch: new Error("x") })).rejects.toThrow("x");
  });

  test("of an index that never had one are none", async () => {
    const { answer, bodies } = await run(documents({}), {
      index: { ...INDEX, primaryKey: null },
      fetch: results([]),
    });
    expect(bodies).toHaveLength(2);
    expect(await rowsOf(answer as never)).toEqual([]);
  });

  test("of an index that is none of Meilisearch's are no answer", async () => {
    for (const index of [{ ...INDEX, primaryKey: 5 }, { ...INDEX, updatedAt: 5 }, []]) {
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      await expect(run(documents({}), { index })).rejects.toThrow("not one of Meilisearch");
    }
    for (const fetch of [{}, { results: [1] }, { results: {} }, results(Array.from({ length: 502 }, () => ({})))]) {
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      await expect(run(documents({}), { index: INDEX, fetch })).rejects.toThrow("not one of Meilisearch");
    }
    await expect(run(documents({}), { index: new Error("defect") })).rejects.toThrow("defect");
  });
});

describe("a search", () => {
  const MOST = { maxTotalHits: 1_000 };

  test("sends its members with the page's numbers, and is whole where nothing was left out", async () => {
    const { answer, requests, messages } = await run(search({ q: "river", offset: 3 }), {
      search: hits([{ id: 1 }], 4),
      pagination: MOST,
    });
    expect(requests.map(({ route, body }) => [route, body])).toEqual([
      ["search", '{"q":"river","offset":3,"limit":500}'],
      ["pagination", undefined],
    ]);
    expect(messages).toEqual(["About 4 documents match."]);
    expect(answer.pageApplied).toBeTrue();
    expect(await rowsOf(answer as never)).toEqual([{ id: 1 }]);
  });

  test.each([
    [{}, 540, MOST, undefined],
    [{ limit: 1 }, 540, MOST, "About 540 documents match."],
    [{ limit: 1 }, 1, MOST, undefined],
    [{ limit: 0 }, 1, MOST, "About 1 document matches."],
    [{ limit: 0 }, 0, MOST, undefined],
    [
      {},
      1_000,
      MOST,
      "This index answers no more than 1,000 hits to one search (maxTotalHits), and more may match. Narrow the search, or read with documents and a filter.",
    ],
    [{}, 1_000, { maxTotalHits: 5_000 }, undefined],
    [{}, 999, NOT_ALLOWED(), undefined],
    [{}, 1_000, NOT_ALLOWED(), "About 1,000 documents match, and an index may answer no more than its maxTotalHits."],
  ] as const)("%j of %d that match says: %#", async (members, estimate, pagination, sentence) => {
    const found = "limit" in members && members.limit === 0 ? [] : [{ id: 1 }];
    const { messages, answer } = await run(search(members), { search: hits(found, estimate), pagination });
    expect(messages).toEqual(sentence === undefined ? [] : [sentence]);
    const [result] = answer.results;
    const { rows } = (await result?.next({ maxRows: 10, maxBytes: 1_000, measure: () => 1 })) ?? { rows: [] };
    const cut = sentence?.includes("maxTotalHits") === true;
    expect(await result?.close()).toEqual(cut ? {} : { rowCount: rows.length });
  });

  test("a later page starts at its own number, and asks for no limit again", async () => {
    const { requests, messages } = await run(
      search({ q: "x", offset: 10 }),
      { search: hits([{ id: 1 }], 900) },
      { page: { limit: 501, offset: 500 } },
    );
    expect(requests.map(({ body }) => JSON.parse(body ?? ""))).toEqual([{ q: "x", offset: 510, limit: 500 }]);
    expect(messages).toEqual([]);
  });

  test("whose answer has no hits is none", async () => {
    await expect(run(search({}), { search: {}, pagination: MOST })).rejects.toThrow("not one of Meilisearch");
  });
});

test("facets and tasks are answered whole", async () => {
  const facets = await run(search({ facets: ["g"], filter: "n = 9007199254740993" }), {
    search: hits([], 3, { facetDistribution: { g: { a: 3 } } }),
    faceting: { maxValuesPerFacet: 100 },
  });
  expect(facets.answer.pageApplied).toBeFalse();
  expect(facets.messages).toHaveLength(1);
  const tasks = await run({ tasks: {} }, { tasks: { results: [], next: null } });
  expect(await rowsOf(tasks.answer as never)).toEqual([]);
});

describe("before anything is sent", () => {
  test("a text that is no request is refused, and so is each write on a read-only connection", async () => {
    await expect(run({ drop: {} }, {})).rejects.toMatchObject({ kind: "refused-before-send" });
    for (const write of [
      { add: { index: "movies", documents: [{ id: 1 }] } },
      { update: { index: "movies", documents: [{ id: 1 }] } },
      { delete: { index: "movies", ids: [1] } },
    ]) {
      const { send, requests } = scripted({});
      const work = runStatement({
        ...{ send, after: () => send, stop: new AbortController().signal, waitMs: 1, shows: (text) => text },
        ...{ positions: createPositions(), run: createRuns().start("r"), readOnly: true, page: PAGE },
        statement: JSON.stringify(write),
      });
      // oxlint-disable-next-line no-await-in-loop -- one write after the other.
      await expect(work).rejects.toMatchObject({
        kind: "refused-before-send",
        message: expect.stringContaining("This connection is read-only"),
      });
      expect(requests).toEqual([]);
    }
  });
});
