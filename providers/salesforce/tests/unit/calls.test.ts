/**
 * What each act in Studio costs, in the calls the scripted server counts as the documentation does: the table of
 * README.md and docs/salesforce.md, as numbers.
 */
import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fakeSalesforce, type SalesforceOptions } from "../helpers/fake-salesforce";
import { listed, named, orgOf } from "../helpers/org";
import { records } from "../helpers/run";
import { callContext, openContext, resultOf, served } from "../helpers/served";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- one after another, the session before its server.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const KINDS = ["standard", "custom", "setting", "related"];
const CLICK = "SELECT FIELDS(ALL) FROM Made_00000 LIMIT 50";
const LONG = "SELECT Id, Name FROM Account";

async function connected(more: SalesforceOptions = {}) {
  const names = [...named(300), ...named(300, "__c"), ...named(100, "__mdt")];
  const history = named(100, "__History").map((name) => listed(name, { associateEntityType: "History" }));
  const { objects, describes } = orgOf(names);
  const server = await fakeSalesforce({
    objects: [...objects, ...history],
    describes,
    queries: { [CLICK]: { records: records(50) }, [LONG]: { records: records(1_000) } },
    ...more,
  });
  const impl = served(server.port);
  const { handle } = await impl.open(openContext());
  cleanups.push(
    () => server.close(),
    () => impl.close(handle, callContext()),
  );
  const tree = (request: object) => impl.objects?.tree?.(handle, request as never, callContext());
  /** The calls `act` cost. */
  const cost = async (act: () => Promise<unknown>): Promise<number> => {
    const before = server.calls();
    await act();
    return server.calls() - before;
  };
  const page =
    (statement: string, offset: number, limit = 50) =>
    async () =>
      resultOf(await impl.console!.execute(handle, { statement, page: { limit, offset } }, callContext()));
  return { server, impl, handle, tree, cost, page };
}

/** What Studio asks for when a connection becomes active: each folder, its number and its columns, all at once. */
const activation = (tree: (request: object) => unknown) => async () =>
  Promise.all([
    tree({ action: "count", container: [] }),
    ...KINDS.flatMap((kind) => [
      tree({ action: "list", container: [], kind }),
      tree({ action: "describeMany", container: [], kind }),
    ]),
  ]);

test("opening costs nothing, and neither does the check every minute", async () => {
  const { server, impl, handle } = await connected();
  for (let each = 0; each < 10; each += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one check after another, as Studio sends them.
    await impl.health(handle, callContext());
  }
  expect({ calls: server.calls(), tokens: server.count("token") }).toEqual({ calls: 0, tokens: 1 });
});

test("each act costs what the documents say", async () => {
  const { impl, handle, tree, cost, page } = await connected();
  const check = async () => impl.testConnection?.check?.(handle, callContext());
  const panel = async () => impl.monitoring?.panel?.(handle, { panel: "overview" }, callContext());
  const describe = async (name: string) => tree({ action: "describe", path: [name], kind: "standard" });
  const source = async (name: string) =>
    impl.objects?.source?.(handle, { path: [name], kind: "standard" }, callContext());
  expect({
    panelFirst: await cost(panel),
    panelLater: await cost(panel),
    test: await cost(check),
    activation: await cost(activation(tree)),
    activationAgain: await cost(activation(tree)),
    describedAhead: await cost(() => describe("Made_00001")),
    notDescribedAhead: await cost(() => describe("Made_00299")),
    itsSource: await cost(() => source("Made_00299")),
    click: await cost(page(CLICK, 0)),
    query: await cost(page(LONG, 0)),
    more: await cost(async () => {
      for (const offset of [50, 100, 150]) {
        // oxlint-disable-next-line no-await-in-loop -- one page after another.
        await page(LONG, offset)();
      }
    }),
    moreBeyond: await cost(page(LONG, 200)),
  }).toEqual({
    panelFirst: 1,
    panelLater: 0,
    test: 1,
    activation: 9,
    activationAgain: 0,
    describedAhead: 0,
    notDescribedAhead: 1,
    itsSource: 0,
    click: 1,
    query: 1,
    more: 0,
    moreBeyond: 1,
  });
});

test.each<[limit: number, batch: number | undefined, costs: readonly number[]]>([
  [500, undefined, [1, 1, 1, 1]],
  [5_000, undefined, [3, 2]],
  [500, 100, [5, 5]],
])("each page of %i rows, with %p at a time, costs what the documents say", async (limit, batch, costs) => {
  const { page, cost } = await connected({
    queries: { [LONG]: { records: records(12_000), ...(batch === undefined ? {} : { batch }) } },
  });
  const paid: number[] = [];
  // oxlint-disable-next-line no-await-in-loop -- one page after another.
  for (const at of costs.keys()) paid.push(await cost(page(LONG, at * limit, limit)));
  expect(paid).toEqual([...costs]);
});

test("where each description counts, opening the tree costs 26 calls", async () => {
  const { server, tree } = await connected({ compositeCounts: "each" });
  await activation(tree)();
  expect(server.count("describeMany")).toBe(1);
  expect(server.count("objects")).toBe(1);
  expect(server.used()).toBe(26);
});

test("the documents hold this table", () => {
  for (const file of ["README.md", "docs/salesforce.md"]) {
    const text = readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
    for (const row of [
      "| Opening a connection, and the check every minute | 0 |",
      "| Test Connection | 1 |",
      "| The tree with its numbers | 1 |",
      "| Columns for completion, once for each session | at most 8 |",
      "| Opening an object's columns or source | 0 or 1 |",
      "| A click on an object, or the first page of a query, up to 2,000 rows | 1 |",
      "| Load More | 0 while the rows are held, else 1 for up to 2,000 rows |",
      "| The monitoring panel | 0, or 1 before anything else was sent |",
    ]) {
      expect({ file, row, holds: text.includes(row) }).toEqual({ file, row, holds: true });
    }
  }
});
