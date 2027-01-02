/**
 * The served record against an in-process agent: an open and what it is refused for, how a call ends, and what may
 * never happen: a write on a read-only connection, a write sent twice, a dial to another address, the token in anything
 * that is told, a rejection nobody waits for.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { consulProviderImpl } from "../../src/provider";
import { type ConsulServer, consulServer } from "../helpers/consul-server";
import { TOKEN } from "../helpers/credentials";
import { loopbackEgress, throwingEgress } from "../helpers/egress";
import { callContext, openContext, type Opening, refusalOf, rowsOf, served } from "../helpers/served";
import { session, type TestSession } from "../helpers/session";
import { until } from "../helpers/until";

const MAYBE = "The write may have been carried out. Read the keys before you send it again.";
const WRITES = [
  "kv put a x",
  "kv put -cas -modify-index=0 new x",
  "kv put -base64 a eA==",
  "kv delete a",
  "kv delete -cas -modify-index=1 a",
  "kv delete -recurse a",
];
const READS = [
  "kv get a",
  "kv get -recurse",
  "kv get -keys",
  "catalog datacenters",
  "catalog nodes",
  "catalog services",
  "health service web",
  "health checks web",
  "health node n1",
  "health state any",
];

const unhandled: unknown[] = [];
const seen = (error: unknown) => unhandled.push(error);
const servers: ConsulServer[] = [];
beforeEach(() => {
  unhandled.length = 0;
  process.on("unhandledRejection", seen);
});
afterEach(async () => {
  await Bun.sleep(5);
  process.off("unhandledRejection", seen);
  expect(unhandled).toEqual([]);
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function serving(take?: ConsulServer["take"]): Promise<ConsulServer> {
  const server = await consulServer();
  server.take = take;
  servers.push(server);
  return server;
}
const opening = (server: ConsulServer, more?: Opening) => served().open(openContext(server.port, more));

/** Every call of the record that is no command of the editor. */
function calls({ provider, handle, scan }: TestSession): (() => Promise<unknown> | undefined)[] {
  const tree = (request: object) => provider.objects?.tree?.(handle, request as never, callContext());
  const source = (kind: string, name: string) =>
    provider.objects?.source?.(handle, { path: [name], kind }, callContext());
  return [
    () => provider.health?.(handle, callContext()),
    () => provider.testConnection?.check?.(handle, callContext()),
    () => provider.monitoring?.panel?.(handle, { panel: "overview" }, callContext()),
    () => tree({ action: "count", container: [] }),
    () => tree({ action: "list", container: [], kind: "service" }),
    () => tree({ action: "list", container: [], kind: "node" }),
    () => tree({ action: "describeMany", container: [], kind: "service" }),
    () => source("key", "a"),
    () => source("node", "n1"),
    () => scan(),
  ];
}

describe("an open", () => {
  test("asks for the version and for the service every datacenter has, with the token", async () => {
    const server = await serving();
    await opening(server);
    expect(server.asked().sort()).toEqual(["GET /v1/agent/version", "GET /v1/health/service/consul?stale="]);
    for (const { headers } of server.requests) expect(headers["x-consul-token"]).toBe(TOKEN);
  });

  test("that is refused closes its sockets", async () => {
    const server = await serving(() => ({ status: 403, body: "ACL not found" }));
    expect(await refusalOf(opening(server))).toEqual({
      kind: "authentication",
      message: "The server does not know this ACL token, or it has expired.",
    });
    await until(() => server.sockets.open === 0);
  });

  test("that is stopped, or whose time is over, ends at once", async () => {
    const server = await serving(() => null);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 20);
    expect((await refusalOf(opening(server, { signal: stop.signal }))).kind).toBe("cancelled");
    expect((await refusalOf(opening(server, { deadlineMs: 60 }))).kind).toBe("timeout");
    await until(() => server.sockets.open === 0);
  });

  test("gives each request 30 seconds, whatever more the call allows", async () => {
    const server = await serving();
    const timeout = spyOn(AbortSignal, "timeout");
    try {
      await opening(server, { deadlineMs: 120_000 });
      expect(timeout.mock.calls).toEqual([[30_000], [30_000]]);
    } finally {
      timeout.mockRestore();
    }
  });

  test("that would send the token in the clear, or has no egress service, sends nothing", async () => {
    const server = await serving();
    for (const more of [{ connection: { host: "consul.example" } }, { egress: null }]) {
      // oxlint-disable-next-line no-await-in-loop -- one connection at a time, so a failure names its own.
      expect((await refusalOf(opening(server, more))).kind).toBe("config");
    }
    const refusal = new Error("Studio refuses this address");
    const refused = opening(server, { egress: throwingEgress(refusal) });
    expect((await refusalOf(refused)).message).toBe(refusal.message);
    expect(server.sockets.dialled).toBe(0);
  });
});

test("every dial goes to Host, whatever address the catalog names", async () => {
  const egress = loopbackEgress();
  const other = await serving();
  const Node = { Node: "n2", Address: `127.0.0.1:${other.port}` };
  const connection = { host: "consul.example", allowInsecureAuth: true };
  const open = await session({ connection, egress, keys: { a: "1" } });
  open.server.take = ({ path }) => {
    if (path === "/v1/status/leader") return { body: JSON.stringify(Node.Address) };
    return path === "/v1/catalog/nodes" ? { body: [Node] } : undefined;
  };
  for (const call of [...calls(open), ...READS.map((statement) => () => open.run(statement))]) {
    // oxlint-disable-next-line no-await-in-loop -- one call at a time.
    await call();
  }
  expect(new Set([...egress.asked, ...egress.resolved])).toEqual(new Set(["consul.example"]));
  expect(other.sockets.dialled).toBe(0);
});

describe("a read-only connection", () => {
  test("refuses each write before anything is sent, and reads", async () => {
    const open = await session({ keys: { a: "1" }, policy: { refuseWrites: true } });
    for (const statement of WRITES) {
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      expect(await refusalOf(open.run(statement))).toEqual({
        kind: "refused-before-send",
        outcome: "not-sent",
        message: `This connection is read-only, and ${statement.split(" ").slice(0, 2).join(" ")} writes. Nothing was sent.`,
      });
    }
    expect(open.asked()).toEqual([]);
    for (const call of [...calls(open), ...READS.map((statement) => () => open.run(statement))]) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await call();
    }
    expect([open.server.writes(), String(open.server.store.get("a")?.value)]).toEqual([0, "1"]);
  });

  test("is one also where Studio alone opened it so, asked of the package itself", async () => {
    const server = await serving();
    const impl = consulProviderImpl();
    const { handle } = await impl.open(openContext(server.port, { policy: { readOnly: true } }));
    const before = server.requests.length;
    for (const statement of WRITES) {
      const run = impl.console?.execute?.(handle, { statement, page: { unlimited: true } }, callContext());
      // oxlint-disable-next-line no-await-in-loop -- one write at a time, so a failure names its own.
      expect((await refusalOf(run)).kind).toBe("refused-before-send");
    }
    expect(server.requests).toHaveLength(before);
    await impl.close(handle, callContext());
  });
});

test("a write whose connection is cut is told as open, and is sent once", async () => {
  for (const statement of WRITES) {
    // oxlint-disable-next-line no-await-in-loop -- one server after another.
    const open = await session({ keys: { a: "1" }, take: (_, response) => (response.destroy(), null) });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const { kind, message } = await refusalOf(open.run(statement));
    expect([kind, message.endsWith(MAYBE)]).toEqual(["connection", true]);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await Bun.sleep(20);
    expect(open.asked()).toHaveLength(1);
  }
});

describe("a run", () => {
  test("is cancelled by its own name alone, and the name is free afterwards", async () => {
    const open = await session({ keys: { a: "1" }, take: () => null });
    const cancel = (runId: string) => open.provider.console?.cancel?.(open.handle, { runId }, callContext());
    const run = refusalOf(open.run("kv get a", undefined, "one"));
    await until(() => open.asked().length === 1);
    expect(await cancel("two")).toEqual({ cancelled: false });
    expect(await refusalOf(open.run("kv get a", undefined, "one"))).toMatchObject({
      message: "A run of this name is already running on this connection. Nothing was sent.",
    });
    expect(await cancel("one")).toEqual({ cancelled: true });
    expect((await run).kind).toBe("cancelled");
    expect(await cancel("one")).toEqual({ cancelled: false });
    open.server.take = undefined;
    await open.run("kv get a", undefined, "one");
    expect(await cancel("one")).toEqual({ cancelled: false });
    await refusalOf(open.run("no command", undefined, "one"));
    expect(await cancel("one")).toEqual({ cancelled: false });
  });

  test("ends at the statement timeout, at its call's deadline and with its session", async () => {
    const hanging = () => null;
    const late = await session({ statementTimeoutMs: 60, take: hanging });
    expect(await refusalOf(late.run("kv get a"))).toEqual({
      kind: "timeout",
      message: "The server did not answer within 1 second.",
    });
    const { provider, handle } = await session({ take: hanging });
    // The host's signal fires with the deadline.
    const context = callContext({ deadlineMs: 100, signal: AbortSignal.timeout(100) });
    const statement = { statement: "kv put a 1", page: { unlimited: true } } as const;
    const ended = await refusalOf(provider.console?.execute?.(handle, statement, context));
    expect([ended.kind, ended.message.endsWith(MAYBE)]).toEqual(["timeout", true]);
    const closed = await session({ take: hanging });
    const run = refusalOf(closed.run("kv get a"));
    await until(() => closed.asked().length === 1);
    await closed.close();
    expect((await run).kind).toBe("connection");
    await until(() => closed.server.sockets.open === 0);
  });

  test("keeps its own failure where a stop follows it", async () => {
    const open = await session({ take: () => ({ status: 403, body: "Permission denied" }) });
    const stop = new AbortController();
    const refused = refusalOf(open.run("kv get a", undefined, undefined, stop.signal));
    void refused.then(() => stop.abort());
    expect((await refused).kind).toBe("permission");
  });
});

test("a close opens no socket for the reads that wait for one", async () => {
  const egress = loopbackEgress();
  const open = await session({ connection: { host: "localhost" }, egress, take: () => null });
  const before = open.server.sockets.dialled;
  const runs = Array.from({ length: 7 }, () => refusalOf(open.run("kv get a")));
  await until(() => open.asked().length > 0);
  await until(() => open.server.sockets.open === 4);
  await open.close();
  expect((await Promise.all(runs)).map(({ kind }) => kind)).toEqual(Array(7).fill("connection"));
  await until(() => open.server.sockets.open === 0);
  // Time for a socket that one of the waiting reads would open after all.
  await Bun.sleep(50);
  expect(open.server.sockets.open).toBe(0);
  expect(open.server.sockets.dialled - before).toBeLessThanOrEqual(4);
});

describe("the token", () => {
  const forms = [TOKEN, JSON.stringify(TOKEN).slice(1, -1), encodeURIComponent(TOKEN), "fixture-token"];

  /** Everything each call answers or throws, from an agent that gives `take`'s answer after the open. */
  async function told(take: ConsulServer["take"]): Promise<string> {
    const open = await session({ take });
    const every = [
      ...calls(open),
      ...[...READS, ...WRITES].map((statement) => async () => {
        const answer = await open.provider.console?.execute?.(
          open.handle,
          { statement, page: { limit: 50, offset: 0 } },
          callContext(),
        );
        if (answer === undefined) throw new Error("execute is not served");
        return { warnings: answer.warnings, rows: await rowsOf(answer) };
      }),
    ];
    const said: string[] = [];
    for (const call of every) {
      // oxlint-disable-next-line no-await-in-loop -- one call at a time, as a user makes them.
      const answer = await Promise.resolve(call()).catch((error: Error) => {
        const cause = error.cause as Error | undefined;
        return { message: error.message, stack: error.stack, cause: cause?.message, causeStack: cause?.stack };
      });
      said.push(JSON.stringify(answer));
    }
    expect(open.asked().length).toBeGreaterThanOrEqual(every.length);
    for (const { target, text } of open.server.requests) said.push(target, text);
    return said.join("\n");
  }

  test.each([200, 400, 401, 403, 404, 409, 429, 500, 503])(
    "is in nothing told of an agent that repeats it with %d",
    async (status) => {
      const words = `sent ${forms.join(" and ")}`;
      const texts = [
        await told(() => ({ status, body: words })),
        await told(() => ({ status, body: { Results: null, Errors: [{ OpIndex: 0, What: words }] } })),
      ];
      for (const form of forms) for (const text of texts) expect(text).not.toContain(form);
    },
  );

  test("is in no row, tree or source of an agent that repeats it in every member", async () => {
    const said = `sent ${TOKEN}`;
    const KV = { Key: "a", Value: Buffer.from(said).toString("base64"), Flags: 0, ModifyIndex: 7, Session: said };
    const Node = { Node: said, Address: said, ID: said, Meta: { said } };
    const Service = { ID: said, Service: said, Tags: [said], Meta: { said } };
    const Checks = [{ CheckID: said, Status: said, Output: said, Name: said }];
    const text = await told(({ path }) => {
      if (path === "/v1/txn") return { body: { Results: [{ KV }], Errors: null } };
      if (path === "/v1/status/leader") return { body: JSON.stringify(said) };
      if (path.startsWith("/v1/kv/") || path.endsWith("peers") || path.endsWith("datacenters")) return { body: [said] };
      if (path.endsWith("/services")) return { body: { [said]: [said] } };
      if (path.endsWith("/nodes")) return { body: [Node] };
      if (path.includes("node-services")) return { body: { Node, Services: [Service] } };
      if (path.includes("/health/service/")) return { body: [{ Node, Service, Checks }] };
      if (path.includes("/health/")) return { body: Checks };
      return { body: { Usage: { [said]: { Nodes: 1 } }, Healthy: true, HumanVersion: said, said } };
    });
    expect(text).not.toContain("fixture-token");
    expect(text).not.toContain(KV.Value.slice(8, 40));
  });
});
