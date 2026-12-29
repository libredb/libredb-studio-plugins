/** One run by its operation: what is sent, what is shown, and what never leaves the package. */
import { describe, expect, test } from "bun:test";
import { encodedRowBytes, type ResultSource } from "@libredb/provider-sdk/calls";
import { ChromadbError } from "../../src/errors";
import { runStatement } from "../../src/execute";
import { createPositions } from "../../src/positions";
import { createRuns } from "../../src/runs";
import { ID } from "../helpers/fake-server";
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

function run(server: Scripted, statement: string, { readOnly = false, database = "", offset = 0 } = {}) {
  const runs = createRuns();
  const input = { positions: createPositions(), page: { limit: 501, offset }, database: database || undefined };
  const answer = runStatement({ ...input, send: server.send, run: runs.start("r"), readOnly, statement });
  return { runs, answer };
}
const WRITES = [...MAKES, ...CHANGES.map(([, statement]) => statement)];

describe("the collection", () => {
  test.each([
    ["the text's own", ', "database": "a"', "b", "a"],
    ["the connection's", "", "b", "b"],
    ["the server's default", "", "", "default_database"],
  ])("is found by its name in the database: %s", async (_what, rest, connected, database) => {
    const server = scripted({ count: "3" });
    await run(server, `{"count": {"collection": "docs"${rest}}}`, { database: connected }).answer;
    expect(server.requests).toEqual([
      { route: "collection", database, collection: "docs" },
      { route: "count", database, id: ID },
    ]);
  });

  test.each([[{}], [{ id: "docs" }], [{ id: `../${ID}` }], [[]], ["3"]])(
    "under no id of the server's nothing is asked: %j",
    async (body) => {
      for (const statement of [...Object.values(READS), ...WRITES]) {
        const server = scripted({ collection: body });
        // oxlint-disable-next-line no-await-in-loop -- one text at a time, so a failure names its own.
        await expect(run(server, statement).answer).rejects.toMatchObject({ kind: "connection" });
        expect(server.routes()).toEqual(["collection"]);
      }
    },
  );
});

test("a count is one number", async () => {
  const { answer, runs } = run(scripted({ count: "3" }), READS.count ?? "");
  const { results, warnings, pageApplied } = await answer;
  expect(await rowsOf(results[0])).toMatchObject({ names: ["count"], rows: [[3]] });
  expect([warnings, pageApplied]).toEqual([[], false]);
  // Its run is over, so its name is free.
  expect(runs.cancel("r")).toBe(false);
  await expect(run(scripted({ count: "{}" }), READS.count ?? "").answer).rejects.toThrow("not one of Chroma");
});

test("a query shows each result as a row, its keys sorted, and says which keys have no column", async () => {
  const long = "k".repeat(1_001);
  const server = scripted({
    query: `{"ids":[["a","b"]],"distances":[[0.5,1]],"documents":[["one",null]],"metadatas":[[{"z":9007199254740993,"b":[1,9007199254740993]},{"a":true,"${long}":1}]]}`,
  });
  const { results, warnings, pageApplied } = await run(server, READS.query ?? "").answer;
  expect(server.bodies()[1]).toEqual({
    query_embeddings: [[1, 2]],
    include: ["documents", "metadatas", "distances"],
    n_results: 10,
  });
  const { names, rows, texts } = await rowsOf(results[0]);
  expect(names).toEqual(["id", "distance", "document", "a", "b", "z"]);
  expect(rows).toEqual([
    ["a", 0.5, "one", undefined, [1, "9007199254740993"], "9007199254740993"],
    ["b", 1, null, true, undefined, undefined],
  ]);
  expect(texts).toEqual([{ row: 0, column: 4, text: "[1,9007199254740993]" }]);
  expect(warnings.map(({ message }) => message)).toEqual([expect.stringContaining("1 metadata key that is longer")]);
  expect(pageApplied).toBe(false);
});

test("a query of a collection that never had a record has no rows and is not sent, read-only or not", async () => {
  for (const readOnly of [false, true]) {
    const server = scripted({ collection: { id: ID, name: "docs", dimension: null } });
    // oxlint-disable-next-line no-await-in-loop -- one run at a time, so a failure names its own.
    const { results, warnings } = await run(server, READS.query ?? "", { readOnly }).answer;
    expect(server.routes()).toEqual(["collection"]);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect(await rowsOf(results[0])).toMatchObject({ names: ["id", "distance", "document"], rows: [] });
    expect(warnings).toEqual([]);
  }
});

test.each(["cancelled", "timeout"] as const)("a write that ends before it was sent says so: %s", async (kind) => {
  const ended = () => new ChromadbError(kind, "It ended.");
  const [upsert = ""] = WRITES.filter((statement) => statement.includes('"upsert"'));
  for (const replies of [{ collection: ended() }, { get: ended() }]) {
    const server = scripted(replies);
    // oxlint-disable-next-line no-await-in-loop -- one run at a time, so a failure names its own.
    await expect(run(server, upsert).answer).rejects.toMatchObject({ kind, message: "It ended. Nothing was written." });
    expect(server.routes()).not.toContain("upsert");
  }
  for (const statement of Object.values(READS)) {
    const server = scripted({ collection: ended() });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await expect(run(server, statement).answer).rejects.toMatchObject({ kind, message: "It ended." });
  }
});

test("a paged read keeps its run until it is closed, and its page is the host's", async () => {
  const page = { ids: ["a"], documents: ["one"], metadatas: [null] };
  const { answer, runs } = run(scripted({ get: page }), READS.get ?? "");
  const { results, pageApplied } = await answer;
  expect(pageApplied).toBe(true);
  expect(runs.cancel("r")).toBe(true);
  await results[0]?.close();
  expect(runs.cancel("r")).toBe(false);
});

describe("read-only", () => {
  test.each(WRITES)("sends nothing of %s, on a first page and on a later one", async (statement) => {
    for (const offset of [0, 5]) {
      const server = scripted({});
      const { answer, runs } = run(server, statement, { readOnly: true, offset });
      // oxlint-disable-next-line no-await-in-loop -- one run at a time, so a failure names its own.
      await expect(answer).rejects.toMatchObject({
        kind: "refused-before-send",
        message: expect.stringContaining("read-only"),
      });
      expect(server.requests).toEqual([]);
      expect(runs.cancel("r")).toBe(false);
    }
  });

  test.each(Object.values(READS))("sends no write for %s", async (statement) => {
    const server = scripted({ count: "1", get: { ids: [] }, query: { ids: [[]] } });
    await run(server, statement, { readOnly: true }).answer.catch(() => undefined);
    expect(server.routes()).toHaveLength(2);
    for (const route of server.routes()) expect(["collection", "get", "query", "count"]).toContain(route);
  });
});

test("a text that is no request sends nothing", async () => {
  const server = scripted({});
  await expect(run(server, "SELECT 1").answer).rejects.toMatchObject({ kind: "refused-before-send" });
  expect(server.requests).toEqual([]);
});
