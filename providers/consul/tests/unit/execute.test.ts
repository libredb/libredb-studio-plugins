/** Each command of the editor as the requests it sends, the rows it answers and what is said of them. */
import { describe, expect, test } from "bun:test";
import { callContext, refusalOf } from "../helpers/served";
import { session } from "../helpers/session";
import { until } from "../helpers/until";

const run = async (statement: string, keys: Readonly<Record<string, string>> = { a: "one" }) => {
  const open = await session({ keys });
  return { ...(await open.run(statement)), asked: open.asked(), server: open.server };
};
const CHECK = {
  node: "n1",
  name: "c1",
  checkId: "c1",
  service: null,
  serviceId: null,
  type: null,
  output: "line 1\nline 2",
  notes: null,
};

describe("a key", () => {
  test("is one row", async () => {
    const { rows, notices, end, asked } = await run("kv get a");
    expect(rows).toEqual([
      expect.objectContaining({ key: "a", value: "one", encoding: "utf8", flags: 0, lockIndex: 0, session: null }),
    ]);
    expect([notices, end, asked]).toEqual([[], { rowCount: 1 }, ["PUT /v1/txn"]]);
  });

  test("that is not there is no row, and one that may not be read a refusal", async () => {
    const open = await session({ keys: { a: "" } });
    const { rows, notices } = await open.run("kv get none");
    expect([rows, notices]).toEqual([[], ["The key none does not exist."]]);
    open.server.hidden.add("a");
    expect(await refusalOf(open.run("kv get a"))).toEqual({
      kind: "permission",
      message: "This token may not read the key a.",
    });
  });

  test("that is not there and begins with / says how the consul command reads it", async () => {
    const open = await session({ keys: { "app/a": "1", "/b": "2" } });
    expect((await open.run("kv get /app/a")).notices).toEqual([
      "The key /app/a does not exist.",
      "The consul command leaves out a / in front of a key, and here it is a part of it.",
    ]);
    expect((await open.run("kv get /b")).notices).toEqual([]);
  });

  test("is read by its whole name, whatever is in it", async () => {
    const keys = { "a//b": "1", "a/./b": "2", "../a": "3", "a%2Fb": "4", " a ": "5", "a/b": "none of them" };
    const open = await session({ keys });
    for (const [key, value] of Object.entries(keys)) {
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      expect((await open.run(`kv get '${key}'`)).rows[0]).toMatchObject({ key, value });
    }
  });
});

describe("names", () => {
  test("are one level, or whole without a separator", async () => {
    const keys = { "a/b/c": "", "a/d": "", b: "" };
    expect((await run("kv get -keys", keys)).rows).toEqual([{ key: "a/" }, { key: "b" }]);
    expect((await run("kv get -keys -separator= a", keys)).rows).toEqual([{ key: "a/b/c" }, { key: "a/d" }]);
    const none = await run("kv get -keys x", keys);
    expect([none.rows, none.notices]).toEqual([[], []]);
  });

  test("say that they are not all where the server left some out", async () => {
    const open = await session({ keys: { a: "", b: "" } });
    open.server.hidden.add("a");
    for (const statement of ["kv get -keys", "kv get -recurse"]) {
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      const { rows, notices, end } = await open.run(statement);
      expect([rows.length, notices, end]).toEqual([
        1,
        ["This token may not read everything, so the list is not whole."],
        {},
      ]);
    }
  });
});

test("a prefix that is no folder says what it reaches", async () => {
  const keys = { "app/x": "1", apple: "2" };
  const { rows, notices } = await run("kv get -recurse app", keys);
  expect(rows).toHaveLength(2);
  expect(notices).toEqual(["Every key that begins with app is read, not only those below app/."]);
  expect((await run("kv get -recurse app/", keys)).notices).toEqual([]);
});

describe("the catalog and the checks", () => {
  test("datacenters, services and nodes", async () => {
    expect((await run("catalog datacenters")).rows).toEqual([{ datacenter: "dc1" }, { datacenter: "dc2" }]);
    expect((await run("catalog services")).rows).toEqual([
      { service: "consul", tags: [] },
      { service: "web", tags: ["t1", "a,b"] },
    ]);
    expect((await run("catalog nodes")).rows).toEqual([
      {
        node: "n1",
        address: "10.1.1.1",
        datacenter: "dc1",
        id: "00000000-0000-0000-0000-000000000001",
        taggedAddresses: null,
        meta: { rack: "7" },
      },
    ]);
  });

  test("an instance has the worst state of its checks, and its node's address where it has none", async () => {
    const { rows } = await run("health service web");
    expect(rows).toEqual([
      {
        service: "web",
        id: "web1",
        node: "n1",
        address: "10.9.9.9",
        port: 80,
        status: "warning",
        passing: 1,
        warning: 1,
        critical: 0,
        tags: ["t1", "a,b"],
        meta: { version: "2" },
        kind: null,
        nodeAddress: "10.1.1.1",
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain("a-secret-setting");
    expect((await run("health service consul")).rows[0]).toMatchObject({ address: "10.1.1.1", status: "passing" });
  });

  test("checks of a service, a node and a state", async () => {
    expect((await run("health checks web")).rows).toEqual([
      { ...CHECK, status: "warning", service: "web", serviceId: "web1" },
    ]);
    expect((await run("health node n1")).rows).toHaveLength(2);
    expect((await run("health state critical")).rows).toEqual([{ ...CHECK, status: "critical" }]);
  });

  test("nothing under a name says what that can mean", async () => {
    const service = "No service has this name, or it may not be read.";
    expect((await run("health service none")).notices).toEqual([service]);
    expect((await run("health checks none")).notices).toEqual([service]);
    expect((await run("health node none")).notices).toEqual([
      "No node has this name, it has no checks, or it may not be read.",
    ]);
    expect((await run("health state warning")).notices).toEqual([]);
  });

  test("-stale is sent, and said", async () => {
    for (const statement of [
      "kv get -stale a",
      "kv get -keys -stale",
      "kv get -recurse -stale",
      "catalog nodes -stale",
      "catalog services -stale",
      "health service -stale web",
      "health checks -stale web",
      "health node -stale n1",
      "health state -stale any",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      const { asked, notices } = await run(statement);
      expect(asked.every((target) => target.includes("stale="))).toBe(true);
      expect(notices).toEqual(["Answered by any server, so it may be behind the leader."]);
    }
  });
});

describe("a page", () => {
  const keys = Object.fromEntries(Array.from({ length: 7 }, (_, at) => [`k${at}`, String(at)]));

  test("goes on behind the last row, whatever came and went", async () => {
    const { run: page, server } = await session({ keys });
    const first = await page("kv get -recurse", { limit: 3, offset: 0 });
    expect([first.rows.map(({ key }) => key), first.end]).toEqual([["k0", "k1", "k2"], {}]);
    server.store.delete("k1");
    server.seed("a", "before them");
    const second = await page("kv get -recurse", { limit: 3, offset: 3 });
    expect(second.rows.map(({ key }) => key)).toEqual(["k3", "k4", "k5"]);
    expect((await page("kv get -recurse", { limit: 3, offset: 6 })).rows.map(({ key }) => key)).toEqual(["k6"]);
  });

  test("counts the rows only where it is the first and the host took all of them", async () => {
    const open = await session({ keys });
    expect((await open.run("kv get -recurse", { limit: 8, offset: 0 })).end).toEqual({ rowCount: 7 });
    await open.run("kv get -recurse", { limit: 5, offset: 0 });
    expect((await open.run("kv get -recurse", { limit: 5, offset: 5 })).end).toEqual({});
    const request = { statement: "kv get -recurse", page: { limit: 8, offset: 0 } };
    const answer = await open.provider.console?.execute?.(open.handle, request, callContext());
    const batch = await answer?.results[0]?.next({ maxRows: 3, maxBytes: 1_000_000, measure: () => 1 });
    expect(batch?.rows).toHaveLength(3);
    expect(await answer?.results[0]?.close()).toEqual({});
  });

  test("of a list that is not known to be whole is not counted", async () => {
    const without = { headers: { "x-consul-default-acl-policy": "deny" } };
    const filtered = { headers: { "x-consul-results-filtered-by-acls": "true" } };
    const nobody = await session({ connection: { password: "" }, take: () => ({ body: { web: [] }, ...without }) });
    expect((await nobody.run("catalog services")).end).toEqual({});
    const part = await session({ take: () => ({ body: { web: [] }, ...filtered }) });
    expect((await part.run("catalog services")).end).toEqual({});
  });

  test("of a list that came whole asks for nothing", async () => {
    const open = await session();
    expect((await open.run("catalog services", { limit: 1, offset: 0 })).rows).toMatchObject([{ service: "consul" }]);
    open.asked();
    expect((await open.run("catalog services", { limit: 1, offset: 1 })).rows).toMatchObject([{ service: "web" }]);
    expect(open.asked()).toEqual([]);
  });

  test("nobody holds is refused before anything is sent", async () => {
    const open = await session({ keys });
    const refused = await refusalOf(open.run("kv get -recurse", { limit: 3, offset: 3 }));
    expect(refused.kind).toBe("offset-unsupported");
    expect(open.asked()).toEqual([]);
  });

  test("that failed is asked for again from its first row", async () => {
    const open = await session({ keys });
    await open.run("kv get -recurse", { limit: 3, offset: 0 });
    open.server.take = () => ({ status: 500, body: "rpc error" });
    await expect(open.run("kv get -recurse", { limit: 3, offset: 3 })).rejects.toThrow();
    open.server.take = undefined;
    expect((await open.run("kv get -recurse", { limit: 3, offset: 3 })).rows.map(({ key }) => key)).toEqual([
      "k3",
      "k4",
      "k5",
    ]);
  });
});

describe("the bound over the answers of one run", () => {
  const keys = Object.fromEntries(Array.from({ length: 128 }, (_, at) => [`k${at}`, "x".repeat(200_000)]));

  test("ends the rows behind the last part that is whole, and says so", async () => {
    const open = await session({ keys, total: { mib: 20, parts: 1_000_000 } });
    const first = await open.run("kv get -recurse", { unlimited: true });
    expect(first.rows).toHaveLength(64);
    expect(first.end).toEqual({ boundApplied: true });
    expect(first.notices).toEqual([
      "The rows end here. The answers to this call are larger than 20 MiB together, the most it may take.",
    ]);
  });

  test("that the first part passes is a failure", async () => {
    const open = await session({ keys, total: { mib: 1, parts: 1_000_000 } });
    expect((await refusalOf(open.run("kv get -recurse"))).kind).toBe("byte-budget-refusal");
    const values = await session({ keys, total: { mib: 100, parts: 10 } });
    expect((await refusalOf(values.run("kv get -keys"))).message).toBe(
      "The answers to this call hold more than 10 values together, the most it may take.",
    );
  });
});

test("text that is no command of the table is refused before anything is sent", async () => {
  const open = await session();
  const { kind, outcome, message } = await refusalOf(open.run("kv export"));
  expect([kind, outcome]).toEqual(["refused-before-send", "not-sent"]);
  expect(message.match(/Nothing was sent\./g)).toHaveLength(1);
  expect(open.asked()).toEqual([]);
});

test("a result that is closed ends the read that is out for its next rows", async () => {
  // Enough for two parts: the values of the first come to its bound.
  const value = "x".repeat(200_000);
  const { server, provider, handle } = await session({
    keys: Object.fromEntries(Array.from({ length: 90 }, (_, at) => [`k${String(at).padStart(2, "0")}`, value])),
  });
  const request = { statement: "kv get -recurse k", page: { unlimited: true } } as const;
  const [result] = (await provider.console?.execute?.(handle, request, callContext()))?.results ?? [];
  if (result === undefined) throw new Error("expected a result");
  const measure = () => 1;
  const pull = () => result.next({ maxRows: 1_000, maxBytes: 1_000_000_000, measure });
  expect((await pull()).done).toBe(false);
  const before = server.requests.length;
  server.take = () => null;
  const pulled = refusalOf(pull());
  await until(() => server.requests.length > before);
  const started = performance.now();
  await result.close();
  expect(performance.now() - started).toBeLessThan(1_000);
  expect((await pulled).message).toBe("The request was cancelled.");
});
