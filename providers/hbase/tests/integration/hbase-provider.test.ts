/**
 * The served record against an in-process server: an open and what it is refused for, how a call ends, and what may
 * never happen: a write on a read-only connection, a write sent twice, a dial to another address, a password or a word
 * of the server in anything that is told, a rejection nobody waits for.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { MAY_HAVE_RUN } from "../../src/errors";
import { BASIC, PASSWORD, SIGN_IN } from "../helpers/credentials";
import { loopbackEgress, throwingEgress } from "../helpers/egress";
import { type HBaseServer, MARKED, type TakeOver } from "../helpers/hbase-server";
import { callContext, openContext, type Opening, refusalOf, served } from "../helpers/served";
import { readAll, session, startServer, type TestSession } from "../helpers/session";
import { until } from "../helpers/until";

const WRITES = ["put 'orders', 'a', 'd:q', 'x'", "deleteall 'orders', 'a'", "deleteall 'orders', 'a', 'd'"];
const READS = [
  "scan 'orders'",
  "get 'orders', 'a'",
  "list",
  "list_namespace",
  "list_namespace_tables 'shop'",
  "describe 'orders'",
];

const unhandled: unknown[] = [];
const seen = (error: unknown) => unhandled.push(error);
beforeEach(() => {
  unhandled.length = 0;
  process.on("unhandledRejection", seen);
});
afterEach(async () => {
  await Bun.sleep(5);
  process.off("unhandledRejection", seen);
  expect(unhandled).toEqual([]);
});

async function serving(take?: TakeOver): Promise<HBaseServer> {
  const server = await startServer();
  server.take = take;
  return server;
}
const opening = (server: HBaseServer, more?: Opening) => served().open(openContext(server.port, more));

/** Every call of the record that is no command of the editor. */
function calls({ provider, handle, tree }: TestSession): (() => Promise<unknown> | undefined)[] {
  const container = ["default"];
  return [
    () => provider.health?.(handle, callContext()),
    () => provider.testConnection?.check?.(handle, callContext()),
    () => provider.monitoring?.panel?.(handle, { panel: "overview" }, callContext()),
    () => provider.monitoring?.panel?.(handle, { panel: "tables" }, callContext()),
    () => tree({ action: "containers" }),
    () => tree({ action: "count", container }),
    () => tree({ action: "list", container, kind: "table" }),
    () => tree({ action: "describe", path: ["default", "orders"], kind: "table" }),
    () => tree({ action: "describeMany", container, kind: "table" }),
    () => provider.objects?.source?.(handle, { path: ["default", "orders"], kind: "table" }, callContext()),
  ];
}

describe("an open", () => {
  test("that is refused closes its sockets", async () => {
    const server = await serving(() => ({ status: 403, body: MARKED }));
    expect(await refusalOf(opening(server))).toEqual({
      kind: "permission",
      message: "The server refused the request: its user may not read this.",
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

  test("that would send the password in the clear, or has no egress service, sends nothing", async () => {
    const server = await serving();
    for (const more of [{ connection: { ...SIGN_IN, host: "hbase.example" } }, { egress: null }]) {
      // oxlint-disable-next-line no-await-in-loop -- one connection at a time, so a failure names its own.
      expect((await refusalOf(opening(server, more))).kind).toBe("config");
    }
    const refusal = new Error("Studio refuses this address");
    const refused = opening(server, { egress: throwingEgress(refusal) });
    expect((await refusalOf(refused)).message).toBe(refusal.message);
    expect(server.sockets.dialled).toBe(0);
  });
});

test("every dial goes to Host, whatever address a region names, and no call but a write writes", async () => {
  const egress = loopbackEgress();
  const connection = { ...SIGN_IN, host: "hbase.example", allowInsecureAuth: true };
  const open = await session({ connection, egress, seed: (server) => server.seed("orders", "a", "d:q", "1") });
  for (const call of [...calls(open), ...READS.map((statement) => () => open.run(statement))]) {
    // oxlint-disable-next-line no-await-in-loop -- one call at a time.
    await call();
  }
  expect(new Set([...egress.asked, ...egress.resolved])).toEqual(new Set(["hbase.example"]));
  expect(open.server.writes()).toBe(0);
  expect(open.asked().some((target) => target.includes("scanner"))).toBe(false);
});

describe("a run", () => {
  const hanging: TakeOver = ({ path }) => (path.endsWith("/*") ? null : undefined);

  test("is cancelled by its own name alone, and the name is free afterwards", async () => {
    const open = await session();
    open.server.take = hanging;
    const cancel = (runId: string) => open.provider.console?.cancel?.(open.handle, { runId }, callContext());
    const run = refusalOf(open.run("scan 'orders'", undefined, "one"));
    await until(() => open.server.requests.at(-1)?.path === "/default%3Aorders/*");
    expect(await cancel("two")).toEqual({ cancelled: false });
    expect(await refusalOf(open.run("list", undefined, "one"))).toMatchObject({
      message: "A run of this name is already running on this connection. Nothing was sent.",
    });
    expect(await cancel("one")).toEqual({ cancelled: true });
    expect((await run).kind).toBe("cancelled");
    expect(await cancel("one")).toEqual({ cancelled: false });
    open.server.take = undefined;
    await open.run("list", undefined, "one");
    expect(await cancel("one")).toEqual({ cancelled: false });
    await refusalOf(open.run("no command", undefined, "one"));
    expect(await cancel("one")).toEqual({ cancelled: false });
  });

  test("ends at the statement timeout, at its call's deadline and with its session", async () => {
    const late = await session({ statementTimeoutMs: 60 });
    late.server.take = hanging;
    expect(await refusalOf(late.run("scan 'orders'"))).toEqual({
      kind: "timeout",
      message: "The server did not answer within 1 second.",
    });
    const write = await session();
    write.server.take = ({ method }) => (method === "GET" ? undefined : null);
    // The host's signal fires with the deadline.
    const context = { deadlineMs: 150, signal: AbortSignal.timeout(150) };
    const ended = await refusalOf(write.run("put 'orders', 'a', 'd:q', '1'", undefined, undefined, context));
    expect(ended).toEqual({ kind: "timeout", message: `The server did not answer within 1 second. ${MAY_HAVE_RUN}` });
    const closed = await session();
    closed.server.take = hanging;
    const run = refusalOf(closed.run("scan 'orders'"));
    await until(() => closed.server.requests.at(-1)?.path === "/default%3Aorders/*");
    await closed.close();
    expect((await run).kind).toBe("connection");
    await until(() => closed.server.sockets.open === 0);
  });

  test("that fails while its later rows are read says how", async () => {
    const open = await session({
      seed: (server) => {
        for (let at = 0; at < 600; at += 1) server.seed("orders", `r${1_000 + at}`, "d:q", "v");
      },
    });
    let scans = 0;
    open.server.take = ({ path }) => {
      if (path.endsWith("/*")) scans += 1;
      return scans > 1 ? { status: 500, body: MARKED } : undefined;
    };
    const answer = await open.provider.console?.execute?.(
      open.handle,
      { statement: "scan 'orders'", page: { unlimited: true } },
      callContext(),
    );
    expect(await refusalOf(readAll(answer as NonNullable<typeof answer>))).toMatchObject({ kind: "database" });
  });
});

test("a close opens no socket for the reads that wait for one", async () => {
  const open = await session({ connection: { host: "localhost" }, egress: loopbackEgress() });
  open.server.take = () => null;
  const before = open.server.sockets.dialled;
  const runs = Array.from({ length: 7 }, () => refusalOf(open.run("scan 'orders'")));
  await until(() => open.server.sockets.open === 4);
  await open.close();
  expect((await Promise.all(runs)).map(({ kind }) => kind)).toEqual(Array(7).fill("connection"));
  await Bun.sleep(50);
  expect(open.server.sockets.open).toBe(0);
  expect(open.server.sockets.dialled - before).toBeLessThanOrEqual(4);
});

test("the password and the server's words are in nothing told, whatever the server answers", async () => {
  const forms = [PASSWORD, BASIC, JSON.stringify(PASSWORD).slice(1, -1), encodeURIComponent(PASSWORD), MARKED];
  const words = `sent ${forms.join(" and ")}`;
  for (const status of [200, 302, 400, 401, 403, 404, 429, 500, 503]) {
    // oxlint-disable-next-line no-await-in-loop -- one server after another.
    const open = await session({ connection: SIGN_IN });
    open.server.take = () => ({ status, body: words, headers: { location: "/elsewhere", "x-words": MARKED } });
    const said: string[] = [];
    const every = [...calls(open), ...[...READS, ...WRITES].map((statement) => () => open.run(statement))];
    for (const call of every) {
      // oxlint-disable-next-line no-await-in-loop -- one call at a time, as a user makes them.
      const answer = await Promise.resolve(call()).catch((error: Error) => {
        const cause = error.cause as Error | undefined;
        return { message: error.message, stack: error.stack, cause: cause?.message, causeStack: cause?.stack };
      });
      said.push(JSON.stringify(answer));
    }
    for (const { target, text } of open.server.requests) said.push(target, text);
    for (const form of forms) expect(said.join("\n")).not.toContain(form);
  }
});
