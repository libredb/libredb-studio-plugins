/** The body of a search, word for word, and what of its answer is believed. */
import { describe, expect, test } from "bun:test";
import { countOf, figuresRequest, findFigures, findMessages, messagesRequest, type Scope } from "../../src/search";
import { answered, scripted, searchAnswer } from "../helpers/scripted";

const ID = "6b371bce449fd658c3ae41f6";
const SCOPE: Scope = { query: "level:3", start: 1798751045000, end: 1798754645001, streams: [] };
const MESSAGES = { offset: 4, limit: 101, newestFirst: true };
const body = (more: object) => ({
  queries: [
    {
      id: "q",
      query: { type: "elasticsearch", query_string: "level:3" },
      timerange: { type: "absolute", from: "2026-12-31T21:04:05.000Z", to: "2026-12-31T22:04:05.001Z" },
      ...more,
    },
  ],
});

describe("the body", () => {
  test("for messages", () => {
    const type = { id: "m", type: "messages", limit: 101, offset: 4, sort: [{ field: "timestamp", order: "DESC" }] };
    expect(messagesRequest(SCOPE, MESSAGES)).toEqual(body({ search_types: [type] }));
    expect(messagesRequest({ ...SCOPE, streams: [ID] }, { ...MESSAGES, newestFirst: false })).toEqual(
      body({
        filter: { type: "or", filters: [{ type: "stream", id: ID }] },
        search_types: [{ ...type, sort: [{ field: "timestamp", order: "ASC" }] }],
      }),
    );
  });

  test("for figures, the groups before the steps", () => {
    const groups = { fields: ["source", "level"], limit: 10_001 };
    const series = [{ id: "#", type: "count" }];
    const pivot = { id: "p", type: "pivot", column_groups: [], series, sort: [], rollup: false };
    const values = { type: "values", ...groups };
    const time = { type: "time", fields: ["timestamp"], interval: { type: "timeunit", timeunit: "5m" } };
    expect(figuresRequest(SCOPE, { groups, series })).toEqual(
      body({ search_types: [{ ...pivot, row_groups: [values] }] }),
    );
    expect(figuresRequest(SCOPE, { step: "5m", series })).toEqual(
      body({ search_types: [{ ...pivot, row_groups: [time] }] }),
    );
    expect(figuresRequest(SCOPE, { groups, step: "5m", series })).toEqual(
      body({ search_types: [{ ...pivot, row_groups: [values, time] }] }),
    );
    expect(figuresRequest(SCOPE, { series })).toEqual(body({ search_types: [{ ...pivot, row_groups: [] }] }));
  });

  test.each(['"}]}', 'a "b" \\', '","offset":9', "a\r\nb\u2028", "\ud800", '{"queries":[]}', "$name$", "\u0000"])(
    "holds the editor's text in query_string and nowhere else: %j",
    (query) => {
      const sent = JSON.stringify(messagesRequest({ ...SCOPE, query }, MESSAGES));
      const read = JSON.parse(sent) as ReturnType<typeof body> & { queries: [{ query: { query_string: string } }] };
      expect(read.queries[0].query.query_string).toBe(query);
      read.queries[0].query.query_string = "level:3";
      expect(read).toEqual(messagesRequest(SCOPE, MESSAGES) as never);
    },
  );
});

describe("an answer", () => {
  const found = (change: object) =>
    findMessages(
      async (request) => answered(searchAnswer(request, { messages: [], total_results: 0, ...change })),
      SCOPE,
      MESSAGES,
    );

  test("is its one search type, over the very range that was asked for, with its size", async () => {
    const { result, bytes } = await found({});
    expect(result).toMatchObject({ id: "m", messages: [], total_results: 0 });
    expect(bytes).toBeGreaterThan(100);
  });

  test.each([
    ["another range", { effective_timerange: { from: "2026-12-31T21:04:05.000Z", to: "2026-12-31T22:04:05.000Z" } }],
    ["no range", { effective_timerange: null }],
  ])("over %s is none", async (_what, change) => {
    await expect(found(change)).rejects.toThrow("not one of Graylog");
  });

  test.each([
    [undefined],
    [{}],
    [{ results: {} }],
    [{ results: { q: { search_types: {} } } }],
    [{ results: { q: { search_types: { m: [] } } } }],
  ])("of %j is none", async (data) => {
    await expect(findMessages(scripted({ search: data }).send, SCOPE, MESSAGES)).rejects.toThrow("not one of Graylog");
  });

  test("names with its request what makes it smaller", async () => {
    const said: unknown[] = [];
    const send = async (request: Parameters<typeof searchAnswer>[0]) => {
      said.push([request.query, request.askForLess]);
      return answered(searchAnswer(request, {}));
    };
    await findFigures(send, SCOPE, { series: [] });
    await findFigures(send, SCOPE, { series: [], step: "5m" });
    expect(said).toEqual([
      ["level:3", " Take fewer fields or figures, or narrow the query."],
      ["level:3", " Take a longer step, a lower limit, or fewer fields or figures, or narrow the query."],
    ]);
  });
});

test("a count is a whole number", () => {
  expect([countOf(0), countOf(12)]).toEqual([0, 12]);
  for (const none of [undefined, null, "1", -1, 1.5, Number.NaN]) expect(() => countOf(none)).toThrow("not one of");
});
