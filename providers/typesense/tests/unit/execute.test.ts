/** One run of the editor's text: what is sent, what is answered and what is said beside it. */
import { describe, expect, test } from "bun:test";
import type { PageBound } from "@libredb/provider-sdk/calls";
import { runStatement } from "../../src/execute";
import { createPositions } from "../../src/positions";
import { usualPageSize } from "../../src/reader";
import { createRuns } from "../../src/runs";
import { NOT_ALLOWED, scripted } from "../helpers/scripted";
import { rowsOf } from "../helpers/served";

const hit = (id: string, more: object = {}) => ({ document: { id, title: `t${id}` }, ...more });
const answer = (found: number, hits: readonly object[], more: object = {}) => ({ results: [{ found, hits, ...more }] });

async function run(statement: object | string, reply: unknown, page: PageBound = { limit: 501, offset: 0 }) {
  const { send, requests, bodies } = scripted({ search: reply });
  const runs = createRuns();
  const work = runStatement({
    send,
    positions: createPositions(),
    pageSize: usualPageSize(),
    run: runs.start("r"),
    page,
    statement: typeof statement === "string" ? statement : JSON.stringify(statement),
  });
  const said = await work.catch((error: Error) => {
    // A run that failed lets go of its name.
    expect(runs.cancel("r")).toBe(false);
    throw error;
  });
  return { answer: said, requests, bodies: bodies(), runs, messages: said.warnings?.map(({ message }) => message) };
}
const search = (members: object = {}) => ({ search: { collection: "books", q: "*", ...members } });

test("a search is its rows, with what is said of them and of the hit", async () => {
  const {
    answer: said,
    messages,
    runs,
  } = await run(
    search({ q: "t", query_by: "title", limit: 2 }),
    answer(9, [hit("1", { text_match: 5, curated: true }), hit("2", { text_match: 4 })]),
  );
  expect(said.pageApplied).toBe(true);
  // The run is held until its result is closed.
  expect(runs.cancel("r")).toBe(true);
  expect(messages).toEqual([
    "9 documents match, and this text takes a part of them with limit.",
    'A curation of this collection placed the rows with _curated, whether they match or not, and it may hide others. "enable_curations": false switches it off.',
  ]);
  expect(await rowsOf(said as never)).toEqual([
    { id: "1", title: "t1", _text_match: 5, _curated: true },
    { id: "2", title: "t2", _text_match: 4 },
  ]);
});

test("a whole result is told as one where the host asks for no page", async () => {
  const { answer: said } = await run(search({ limit: 5 }), answer(1, [hit("1")]), { unlimited: true });
  expect(said.pageApplied).toBe(false);
  await said.results[0]?.close();
});

test("a search for no hit says how many match, with one search for none", async () => {
  const { answer: said, bodies, messages, runs } = await run(search({ limit: 0 }), answer(5_000, []));
  expect(messages).toEqual(["5,000 documents match."]);
  expect(said.results[0]).toMatchObject({ columns: [], rowCount: 0, runsWhole: true });
  expect(bodies).toMatchObject([{ searches: [{ offset: 0, limit: 0 }] }]);
  expect(runs.cancel("r")).toBe(false);
});

test("a search for no hit that the server stopped says so, for its number is a part of them", async () => {
  const { messages } = await run(search({ limit: 0 }), answer(4_800, [], { search_cutoff: true }));
  expect(messages).toEqual([
    "4,800 documents match.",
    "The server stopped this search after its time, so rows may be missing. Narrow it, or raise search_cutoff_ms.",
  ]);
});

test("facets are whole at once", async () => {
  const facet = { field_name: "genre", counts: [{ value: "x", count: 3 }], stats: { total_values: 1 } };
  const { answer: said, runs } = await run(search({ facet_by: "genre" }), answer(3, [], { facet_counts: [facet] }));
  expect(said.pageApplied).toBe(false);
  expect(await rowsOf(said as never)).toEqual([{ facet: "genre", value: "x", count: 3 }]);
  expect(runs.cancel("r")).toBe(false);
});

describe("a run that fails", () => {
  test("before anything is sent", async () => {
    await expect(run('{"delete": {"collection": "books"}}', answer(0, []))).rejects.toMatchObject({
      kind: "refused-before-send",
    });
    for (const members of [{ page: 2 }, { limit: -1 }, { facet_by: "a", limit: 5 }]) {
      let sent = 0;
      const reply = () => void (sent += 1);
      // oxlint-disable-next-line no-await-in-loop -- one text at a time, so a failure names its own.
      await expect(run(search(members), reply)).rejects.toMatchObject({ kind: "refused-before-send" });
      expect(sent).toBe(0);
    }
  });

  test("with the server's refusal, and sends nothing again", async () => {
    let sent = 0;
    const reply = ({ name }: { name?: string }) => {
      sent += 1;
      return NOT_ALLOWED({ route: "search", ...(name === undefined ? {} : { name }) });
    };
    await expect(run(search(), reply)).rejects.toMatchObject({ kind: "permission" });
    expect(sent).toBe(1);
  });
});
