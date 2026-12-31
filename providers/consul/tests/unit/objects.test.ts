/** The tree: the names of both kinds, what a refused or too long list becomes, and descriptions without a request. */
import { describe, expect, test } from "bun:test";
import { TOKEN } from "../helpers/credentials";
import { callContext, refusalOf } from "../helpers/served";
import { type Fixture, session } from "../helpers/session";

interface Described {
  readonly detail: { readonly columns: readonly { readonly name: string }[] };
  readonly details: readonly { readonly path: readonly string[] }[];
  readonly truncated?: unknown;
}

const opened = async (fixture: Fixture = {}) => {
  const open = await session(fixture);
  const tree = async (request: object): Promise<unknown> =>
    open.provider.objects?.tree?.(open.handle, request as never, callContext());
  return { ...open, tree };
};
const LIST = { action: "list", container: [] };

test("services and nodes are listed by name and counted", async () => {
  const { tree } = await opened();
  expect(await tree({ action: "containers" })).toEqual({ containers: [] });
  expect(await tree({ action: "count", container: [] })).toEqual({
    counts: { service: { count: 2 }, node: { count: 1 } },
  });
  expect(await tree({ ...LIST, kind: "service" })).toEqual({
    objects: ["consul", "web"].map((name) => ({ path: [name], name, kind: "service" })),
  });
  expect(await tree({ ...LIST, kind: "node" })).toEqual({ objects: [{ path: ["n1"], name: "n1", kind: "node" }] });
});

test("a service's columns are those of its instances, and nothing is asked for them", async () => {
  const { tree, run, asked } = await opened();
  const { detail } = (await tree({ action: "describe", path: ["web"], kind: "service" })) as Described;
  expect(((await tree({ action: "describe", path: ["n1"], kind: "node" })) as Described).detail.columns).toEqual([]);
  expect(asked()).toEqual([]);
  const { answer } = await run("health service web");
  expect(detail.columns.map(({ name }) => name)).toEqual(answer.results[0]?.columns.map(({ name }) => name));
  expect(detail).toMatchObject({ path: ["web"], indexes: [], foreignKeys: [] });
});

test("many are described from the one list, as many as asked for", async () => {
  const { tree, asked } = await opened();
  const all = (await tree({ action: "describeMany", container: [], kind: "service" })) as Described;
  expect(all.details.map(({ path }) => path)).toEqual([["consul"], ["web"]]);
  expect(asked()).toHaveLength(1);
  const first = (await tree({ action: "describeMany", container: [], kind: "service", limit: 1 })) as Described;
  expect([first.details.length, first.truncated]).toEqual([
    1,
    { limit: 1, reason: "The first 1 services by name are described." },
  ]);
});

describe("one kind that cannot be read leaves the other", () => {
  const services = (answer: object): Fixture => ({
    take: ({ path }) => (path === "/v1/catalog/services" ? answer : undefined),
  });
  test.each([
    ["a refusal", { status: 403, body: "Permission denied: x" }, "This token may not list services."],
    [
      "more names than are listed",
      { body: Object.fromEntries(Array.from({ length: 10_001 }, (_, at) => [`s${at}`, []])) },
      "This datacenter has more than 10,000 services, more than the tree lists. Use catalog services in the editor.",
    ],
    [
      "a tag that holds the token",
      { body: { web: [TOKEN] } },
      "The server's answer repeats the ACL token of this connection, so it is not shown. Name other keys to read.",
    ],
  ])("%s", async (_, answer, unavailable) => {
    const { tree } = await opened(services(answer));
    expect(await tree({ action: "count", container: [] })).toEqual({
      counts: { service: { unavailable }, node: { count: 1 } },
    });
    expect((await refusalOf(tree({ ...LIST, kind: "service" }))).message).toBe(unavailable);
  });
});

test("nothing that may be read is not told as nothing that is there", async () => {
  const filtered = { headers: { "x-consul-results-filtered-by-acls": "true" } };
  const { tree } = await opened({
    take: ({ path }) => ({ body: path.endsWith("nodes") ? [] : { web: [] }, ...filtered }),
  });
  expect(await tree({ action: "count", container: [] })).toEqual({
    counts: { service: { count: 1 }, node: { unavailable: "This token may not read any node." } },
  });
});

test("without a token, none that is seen is not told as none that is there", async () => {
  const closed = { headers: { "x-consul-default-acl-policy": "deny" } };
  const { tree } = await opened({
    connection: { password: "" },
    take: ({ path }) => ({ body: path.endsWith("nodes") ? [] : {}, ...closed }),
  });
  const unavailable = "No ACL token was given, and Consul does not say then what it leaves out.";
  expect(await tree({ action: "count", container: [] })).toEqual({
    counts: { service: { unavailable }, node: { unavailable } },
  });
});

test("a service without a name is not listed", async () => {
  const { tree } = await opened({ take: () => ({ body: { "": [], web: [] } }) });
  expect(await tree({ ...LIST, kind: "service" })).toEqual({
    objects: [{ path: ["web"], name: "web", kind: "service" }],
  });
});

test("a server that fails is no count", async () => {
  const { tree } = await opened({ take: () => ({ status: 500, body: "No cluster leader" }) });
  expect((await refusalOf(tree({ action: "count", container: [] }))).kind).toBe("database");
});

test("a path that is no name is refused before anything is sent", async () => {
  const { tree, asked } = await opened();
  for (const path of [["a", "b"], [".."], ["a\n"]]) {
    // oxlint-disable-next-line no-await-in-loop -- one refusal after another.
    expect((await refusalOf(tree({ action: "describe", path, kind: "service" }))).message).toEndWith(
      "Nothing was sent.",
    );
  }
  expect(asked()).toEqual([]);
});
