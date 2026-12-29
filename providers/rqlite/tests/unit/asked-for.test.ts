/** An answer is held against what was asked for: one of another form is an error, and never an empty result. */
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { type FakeServer, fakeServer, LISTS_FUNCTIONS, OPENS, table } from "../helpers/fake-server";
import { callContext, type Handle, openContext, panelOf, refusalOf, run, served, treeOf } from "../helpers/served";

const WRONG = "The answer is not one of rqlite. Check Host and Port.";
const provider = served();
const ctx = () => callContext();
let server: FakeServer;
let handle: Handle;
beforeAll(async () => {
  server = await fakeServer();
  ({ handle } = await provider.open(openContext(server.port)));
});
beforeEach(() => server.routes.clear());
afterAll(async () => {
  await provider.close(handle, ctx());
  await server.close();
});

const answering = (result: object) => {
  const body = ({ statements }: { statements: readonly string[] }) => ({ results: statements.map(() => result) });
  for (const path of ["/db/query", "/db/execute"]) server.routes.set(path, (request) => ({ body: body(request) }));
};

test.each([
  [{}],
  [{ rows_affected: 1 }],
  [{ ...table(["a text"], [["x"]]), error: 7 }],
  [table(Array.from({ length: 32_768 }, () => "a text"))],
])("a read is answered with columns, and with no more than SQLite has: %#", async (result) => {
  answering(result);
  expect((await refusalOf(run(provider, handle, "SELECT a FROM t"))).message).toBe(WRONG);
});

test("a read without rows is one, and a write is answered with rows only where it asks for them", async () => {
  answering(table(["a text"]));
  expect((await run(provider, handle, "SELECT a FROM t")).rows).toEqual([]);
  expect((await run(provider, handle, "DELETE FROM t RETURNING a")).rows).toEqual([]);
  expect((await refusalOf(run(provider, handle, "DELETE FROM t"))).message).toBe(
    `${WRONG} rqlite may have carried it out. Look before you run it again.`,
  );
});

test("a write whose rows cannot be read is told as open", async () => {
  answering(table(["a blob"], [[["x"]]]));
  expect((await refusalOf(run(provider, handle, "DELETE FROM t RETURNING a"))).message).toBe(
    `${WRONG} rqlite may have carried it out. Look before you run it again.`,
  );
});

test("a write that only names a column so is answered without rows", async () => {
  answering({ rows_affected: 1 });
  expect(await run(provider, handle, "UPDATE t SET returning = 1")).toMatchObject({ rows: [], changed: 1 });
});

const calls: readonly (readonly [string, () => Promise<unknown> | undefined])[] = [
  ["health", () => provider.health(handle, ctx())],
  ["the counts", () => treeOf(provider, handle, { action: "count", container: [] })],
  ["a list", () => treeOf(provider, handle, { action: "list", container: [], kind: "view" })],
  ["a describe", () => treeOf(provider, handle, { action: "describe", path: ["t"], kind: "table" })],
  ["a source", () => provider.objects?.source?.(handle, { path: ["t"], kind: "table" }, ctx())],
  ["the overview", () => panelOf(provider, handle, "overview")],
  ["the tables", () => panelOf(provider, handle, "tables")],
  ["the check", () => provider.maintenance?.run?.(handle, { operation: "check" }, ctx())],
];

test.each(calls)("%s takes no columns it did not ask for", async (_name, call) => {
  for (const result of [table(["other text"], [["x"]]), table(["other text"]), {}]) {
    answering(result);
    // oxlint-disable-next-line no-await-in-loop -- one after the other.
    expect((await refusalOf(call())).message).toBe(WRONG);
  }
});

test("a figure that is none is an error where the server always has one", async () => {
  answering(table(["kind text", "n integer"], [["table", "many"]]));
  expect((await refusalOf(treeOf(provider, handle, { action: "count", container: [] }))).message).toBe(WRONG);
  server.routes.set("/db/query", ({ statements }) => ({
    body: {
      results: statements.map((each) =>
        each === "PRAGMA foreign_keys"
          ? table(["foreign_keys integer"], [[null]])
          : table(
              each.includes("page_count") ? ["bytes integer"] : ["kind text", "n integer"],
              each.includes("page_count") ? [[1]] : [],
            ),
      ),
    },
  }));
  expect((await refusalOf(panelOf(provider, handle, "overview"))).message).toBe(WRONG);
});

test("what the node says of itself has its form, or is an error and not a missing permission", async () => {
  const check = () => refusalOf(provider.testConnection?.check?.(handle, ctx()));
  for (const body of [[], {}, { store: 1 }]) {
    server.routes.set("/status", { body });
    // oxlint-disable-next-line no-await-in-loop -- one after the other.
    expect((await check()).message).toBe(WRONG);
  }
  server.routes.set("/status", { body: { store: {} } });
  for (const body of [{}, { nodes: {} }, { nodes: [] }, { nodes: [{}] }]) {
    server.routes.set("/nodes", { body });
    // oxlint-disable-next-line no-await-in-loop -- one after the other.
    expect((await check()).message).toBe(WRONG);
  }
});

test("an open and the names of the functions take no other columns either", async () => {
  answering(table(["other text"], [["3.55.0"]]));
  expect((await refusalOf(provider.open(openContext(server.port)))).message).toBe(WRONG);
  server.routes.clear();
  const own = await provider.open(openContext(server.port, { policy: { refuseWrites: true } }));
  const known = server.results.get(LISTS_FUNCTIONS) as object;
  server.results.set(LISTS_FUNCTIONS, { ...known, columns: ["other"] });
  expect((await refusalOf(run(provider, own.handle, "SELECT 1"))).message).toContain(WRONG);
  expect(server.sent()).not.toContain(OPENS);
  await provider.close(own.handle, ctx());
});
