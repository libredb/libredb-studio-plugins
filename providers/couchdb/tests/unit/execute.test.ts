/** One run by its operation: what is sent, what is shown, and what never leaves the package. */
import { describe, expect, test } from "bun:test";
import { encodedRowBytes, type ResultSource } from "@libredb/provider-sdk/calls";
import { runStatement } from "../../src/execute";
import { createPositions } from "../../src/positions";
import { createRuns } from "../../src/runs";
import { captured, VERSIONS } from "../helpers/captures";
import { type Scripted, scripted } from "../helpers/scripted";
import { CHANGES, MAKES, READS } from "../helpers/statements";

async function rowsOf(source: ResultSource | undefined) {
  if (source === undefined) throw new Error("no result");
  const measure = (row: readonly unknown[]) => encodedRowBytes(row.map((cell) => cell ?? null));
  const { rows } = await source.next({ maxRows: 1_000, maxBytes: 1_048_576, measure });
  const end = await source.close();
  const names = source.columns.map(({ name }) => name);
  return { names, rows, end, texts: [...(source.jsonTexts ?? [])] };
}

function run(server: Scripted, statement: string, { readOnly = false } = {}) {
  const runs = createRuns();
  const input = { positions: createPositions(), secretForms: [], page: { limit: 501, offset: 0 } };
  const answer = runStatement({ ...input, send: server.send, run: runs.start("r"), readOnly, statement });
  return { runs, answer };
}

const get = (rest = "") => `{"get": {"db": "types", "id": "n2"${rest}}}`;

describe.each(VERSIONS)("a document of CouchDB %s", (version) => {
  const revisions = (target: string, body: string) =>
    scripted({ revisions: () => JSON.stringify(captured(version, target, body).body) });

  test("is one row, whose numbers keep their digits", async () => {
    const server = revisions("POST /types/_bulk_get", '{"docs":[{"id":"n2"}]}');
    const { answer, runs } = run(server, get());
    const { results, warnings, pageApplied } = await answer;
    expect(server.requests).toEqual([
      { route: "revisions", db: "types", body: '{"docs":[{"id":"n2"}]}', remedy: "Ask for one revision with rev." },
    ]);
    const { names, rows, texts } = await rowsOf(results[0]);
    expect(names).toEqual(["_id", "_rev", "dec", "e21", "e3", "t", "m"]);
    expect(rows[0]?.slice(2, 6)).toEqual([0.1, 1e21, 1000, Math.PI]);
    expect(texts).toEqual([
      { row: 0, column: 6, text: expect.stringContaining('"big":9007199254740993') as unknown as string },
    ]);
    expect([warnings, pageApplied]).toEqual([[], false]);
    // Its run is over, so its name is free.
    expect(runs.cancel("r")).toBe(false);
  });

  test("with a conflict is a row for each open revision, and says so", async () => {
    const server = revisions("POST /writes/_bulk_get", '{"docs":[{"id":"cf"}]}');
    const { results, warnings } = await run(server, '{"get": {"db": "writes", "id": "cf"}}').answer;
    expect((await rowsOf(results[0])).rows.map(([, rev]) => rev)).toEqual(["1-bbb", "1-aaa"]);
    expect(warnings).toEqual([
      { message: "This document has 2 open revisions. The first is the one other reads answer." },
    ]);
  });

  test("a deleted revision is no open one, and is shown where it is asked for by name", async () => {
    const half = revisions("POST /writes/_bulk_get", '{"docs":[{"id":"half"}]}');
    const { results, warnings } = await run(half, '{"get": {"db": "writes", "id": "half"}}').answer;
    expect((await rowsOf(results[0])).rows).toEqual([["half", "1-aaa", "left"]]);
    expect(warnings).toEqual([]);
    const gone = revisions("POST /writes/_bulk_get", '{"docs":[{"id":"gone"}]}');
    await expect(run(gone, '{"get": {"db": "writes", "id": "gone"}}').answer).rejects.toMatchObject({
      message: "This document is deleted. Its last revision is 1-aaa.",
    });
    const named = revisions("POST /writes/_bulk_get", '{"docs":[{"id":"gone","rev":"1-aaa"}]}');
    const last = await run(named, '{"get": {"db": "writes", "id": "gone", "rev": "1-aaa"}}').answer;
    expect((await rowsOf(last.results[0])).rows).toEqual([["gone", "1-aaa", true]]);
  });

  test.each([
    ["POST /types/_bulk_get", '{"docs":[{"id":"none"}]}', "", "This database has no document with that id"],
    ["POST /writes/_bulk_get", '{"docs":[{"id":"cf","rev":"zz"}]}', ', "rev": "zz"', "Invalid rev format"],
  ])("that is not there is a failure: %s %s", async (target, body, rest, sentence) => {
    const server = revisions(target, body);
    await expect(run(server, get(rest)).answer).rejects.toMatchObject({
      kind: "query",
      message: expect.stringContaining(sentence),
    });
  });

  test("a query's plan is one row", async () => {
    const plan = captured(version, "POST /shop/_explain", '{"selector":{"type":"order"}}').body;
    const server = scripted({ explain: plan });
    const text = '{"explain": {"db": "shop", "selector": {"type": "order"}, "limit": 3, "skip": 1}}';
    const { results, pageApplied } = await run(server, text).answer;
    expect(server.bodies()).toEqual([{ selector: { type: "order" }, limit: 3, skip: 1 }]);
    const { names, rows } = await rowsOf(results[0]);
    expect(names.slice(0, 2)).toEqual(["dbname", "index"]);
    expect(rows).toHaveLength(1);
    expect(pageApplied).toBe(false);
  });
});

test.each([
  ["no results", {}],
  ["no revisions", { results: [{}] }],
  ["neither a document nor an error", { results: [{ docs: [{ ok: null }] }] }],
  ["nothing", null],
])("an answer to get with %s is told as not CouchDB's", async (_, revisions) => {
  await expect(run(scripted({ revisions: () => revisions }), get()).answer).rejects.toMatchObject({
    kind: "connection",
    message: expect.stringContaining("CouchDB"),
  });
});

test("one odd revision leaves the others readable, and more than 1,000 are refused", async () => {
  const docs = [{ ok: { _id: "a" } }, { error: {} }, { ok: null }];
  const { results } = await run(scripted({ revisions: { results: [{ docs }] } }), get()).answer;
  expect((await rowsOf(results[0])).rows).toEqual([["a"]]);
  const many = { results: [{ docs: Array.from({ length: 1_001 }, () => ({ ok: {} })) }] };
  await expect(run(scripted({ revisions: many }), get()).answer).rejects.toMatchObject({
    message: "This document has more than 1,000 open revisions. Ask for one with rev.",
  });
});

test("a paged read keeps its run until it is closed, and its page is the host's", async () => {
  const { answer, runs } = run(scripted({ find: { docs: [{ _id: "a" }], bookmark: "b" } }), READS.find ?? "");
  const { results, pageApplied } = await answer;
  expect(pageApplied).toBe(true);
  expect(runs.cancel("r")).toBe(true);
  await results[0]?.close();
  expect(runs.cancel("r")).toBe(false);
});

describe("read-only", () => {
  test.each([...MAKES, ...CHANGES.map(([, statement]) => statement)])("sends nothing of %s", async (statement) => {
    const server = scripted({});
    const { answer, runs } = run(server, statement, { readOnly: true });
    await expect(answer).rejects.toMatchObject({ message: expect.stringContaining("read-only") });
    expect(server.requests).toEqual([]);
    expect(runs.cancel("r")).toBe(false);
  });

  test.each(Object.values(READS))("sends no write for %s", async (statement) => {
    const server = scripted({});
    const { answer } = run(server, statement, { readOnly: true });
    await answer.catch(() => undefined);
    expect(server.requests.length).toBeGreaterThan(0);
    expect(server.requests.map(({ route }) => route)).not.toContain("write");
  });
});

test("a text that is no request sends nothing", async () => {
  const server = scripted({});
  await expect(run(server, "SELECT 1").answer).rejects.toMatchObject({ kind: "refused-before-send" });
  expect(server.requests).toEqual([]);
});
