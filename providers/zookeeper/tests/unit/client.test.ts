/**
 * The client: its own gate in front of a write, one dial for all, and what became of a write that was stopped or whose
 * connection ended. Whether a write was carried out is read from the server's nodes.
 */
import { describe, expect, test } from "bun:test";
import type { Client } from "../../src/client";
import { type NodeRead, type NodeWrite, ZOOKEEPER_REQUESTS } from "../../src/requests";
import { loopbackEgress } from "../helpers/egress";
import { clientOf, failure, type LineOptions, readerOf, scripted, until } from "../helpers/line";
import { Nodes } from "../helpers/nodes";
import { reply, type Script, type Scripted, type Sent } from "../helpers/zookeeper-server";

const access = [{ permissions: 31, scheme: "world", id: "anyone" }];
const CREATE: NodeWrite = { name: "create", path: "/new", data: Buffer.from("x"), access, sequential: false };
const WRITES: readonly NodeWrite[] = [
  CREATE,
  { name: "createContainer", path: "/new", data: null, access },
  { name: "createTtl", path: "/new", data: null, access, sequential: false, ttlMs: 1 },
  { name: "setData", path: "/a", data: Buffer.from("x"), version: -1 },
  { name: "setAcl", path: "/a", access, version: -1 },
  { name: "delete", path: "/a", version: -1 },
];
const MAYBE = "The write may have been carried out: read the node before you send it again.";
const ROOT: NodeRead = { name: "exists", path: "/" };

const started = async (script: Script = {}, options: LineOptions = {}) => {
  const server = await scripted({ nodes: new Nodes().plant("/a", { data: "1" }), ...script });
  return { server, client: clientOf(server.port, options) };
};

describe("the gate of the client", () => {
  test("refuses every write of the table on a read-only connection, before it dials", async () => {
    const { server, client } = await started({}, { readOnly: true });
    const writing = Object.entries(ZOOKEEPER_REQUESTS).filter(([, { writes }]) => writes);
    expect(WRITES.map(({ name }) => name).toSorted()).toEqual(writing.map(([name]) => name as never).toSorted());
    for (const request of WRITES) {
      // oxlint-disable-next-line no-await-in-loop -- the next one goes over the same connection.
      expect((await failure(readerOf(client).write(request))).message).toBe(
        `The request ${request.name} writes, and the connection is read-only.`,
      );
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await failure(readerOf(client).read(request as never))).message).toBe(
        `The request ${request.name} was asked for as a read.`,
      );
    }
    expect(server.dialled).toBe(0);
  });

  test("lets each of them through on another connection", async () => {
    for (const request of WRITES) {
      // oxlint-disable-next-line no-await-in-loop -- each has a server of its own.
      const { server, client } = await started();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await readerOf(client).write(request);
      expect(server.names()).toEqual(["exists", request.name]);
    }
  });

  test("refuses what the table does not hold", async () => {
    const { server, client } = await started();
    for (const name of ["multi", "reconfig", "toString", "__proto__"]) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await failure(readerOf(client).read({ name, path: "/" } as never))).message).toBe(
        "This is no request of the table.",
      );
    }
    expect(server.dialled).toBe(0);
  });
});

describe("a call that is over before it asks", () => {
  test("dials nothing, and sends nothing on a connection that is there", async () => {
    const { server, client } = await started();
    const over = (): Parameters<typeof readerOf>[1] => ({ signal: AbortSignal.abort() });
    const ends = async (): Promise<void> => {
      expect((await failure(readerOf(client, over()).read(ROOT))).message).toBe("The run was stopped.");
      expect((await failure(readerOf(client, over()).write(CREATE))).message).toBe(
        "The run was stopped. Nothing was sent.",
      );
    };
    await ends();
    await Bun.sleep(20);
    expect(server.dialled).toBe(0);
    await readerOf(client).read(ROOT);
    await ends();
    await readerOf(client).read(ROOT);
    expect(server.names()).toEqual(["exists", "exists", "exists"]);
  });

  test("leaves no listener on its signal, whatever became of each request", async () => {
    const { client } = await started();
    const { signal } = new AbortController();
    let listeners = 0;
    const [add, remove] = [signal.addEventListener.bind(signal), signal.removeEventListener.bind(signal)];
    signal.addEventListener = (...given: Parameters<typeof add>) => {
      listeners += 1;
      add(...given);
    };
    signal.removeEventListener = (...given: Parameters<typeof remove>) => {
      listeners -= 1;
      remove(...given);
    };
    const reader = readerOf(client, { signal });
    await reader.read(ROOT);
    await failure(reader.read({ name: "getData", path: "/none" }));
    await reader.write(CREATE);
    expect(listeners).toBe(0);
  });
});

describe("the dial", () => {
  test("is shared by the calls that come while it is under way, and made again after an end", async () => {
    const egress = loopbackEgress();
    const { server, client } = await started({}, { egress });
    await Promise.all([1, 2, 3].map(() => readerOf(client).read(ROOT)));
    expect(server.connections).toBe(1);
    server.drop();
    await until(() => server.open === 0);
    await Bun.sleep(5);
    await readerOf(client).read(ROOT);
    expect(server.connections).toBe(2);
    expect(egress.asked).toEqual(["127.0.0.1", "127.0.0.1"]);
  });

  test("is not made for a call that is over, nor on a closed connection", async () => {
    const { server, client } = await started();
    const over = { signal: AbortSignal.abort() };
    expect(await failure(readerOf(client, over).read(ROOT))).toMatchObject({ kind: "cancelled" });
    expect(await failure(readerOf(client, { timeoutMs: 0 }).read(ROOT))).toMatchObject({ kind: "timeout" });
    expect(await failure(readerOf(client, over).write(CREATE))).toEqual({
      kind: "cancelled",
      message: "The run was stopped. Nothing was sent.",
    });
    await client.close();
    expect((await failure(readerOf(client).read(ROOT))).message).toBe("The connection was closed.");
    expect(server.dialled).toBe(0);
  });

  test("that fails tells a write that nothing was sent, whatever ended it", async () => {
    const written = async (client: Client) => failure(readerOf(client).write(CREATE));
    const gone = await started();
    await gone.server.close();
    expect(await written(gone.client)).toEqual({
      kind: "connection",
      message: expect.stringMatching(/^Nothing listens on .* Nothing was sent\.$/) as never,
    });
    const mute = await started({ closesUnanswered: true });
    const told = await written(mute.client);
    expect(told).toMatchObject({ kind: "connection" });
    expect(told.message).toEndWith(" Nothing was sent.");
    const slow = await started({ greeting: null });
    const ended = written(slow.client);
    await until(() => slow.server.open === 1);
    await slow.client.close();
    expect((await ended).message).toEndWith(" Nothing was sent.");
    const closed = await started();
    await closed.client.close();
    expect((await written(closed.client)).message).toBe("The connection was closed. Nothing was sent.");
  });

  test("goes on for the others where one call is stopped", async () => {
    let go: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      go = resolve;
    });
    const { server, client } = await started({ answers: () => held.then(() => "usual" as const) });
    const stop = new AbortController();
    const first = failure(readerOf(client, { signal: stop.signal }).read(ROOT));
    const second = readerOf(client).read({ name: "getData", path: "/a" });
    await until(() => server.requests.length === 1);
    stop.abort();
    expect(await first).toMatchObject({ kind: "cancelled" });
    go?.();
    expect(String((await second).data)).toBe("1");
    expect(server.connections).toBe(1);
  });

  test("names the state of the server and its version by srvr alone", async () => {
    const { server, client } = await started();
    expect(await readerOf(client).state()).toMatchObject({ version: "3.10.0", nodes: 5 });
    expect(server.received().toString()).toBe("srvr");
    const silent = await started({ state: null });
    expect(await failure(readerOf(silent.client, { timeoutMs: 30 }).state())).toMatchObject({ kind: "timeout" });
  });

  test("is none where srvr has no answer in 2 seconds", async () => {
    const { client } = await started({ state: null });
    const asked = performance.now();
    expect(await readerOf(client).state()).toEqual({});
    expect(performance.now() - asked).toBeLessThan(3_500);
  });

  test("is no longer asked for once the client is closed", async () => {
    const { server, client } = await started({ state: null });
    const asked = readerOf(client).state();
    await until(() => server.open === 1);
    const closed = performance.now();
    await client.close();
    expect(await asked).toEqual({});
    expect(performance.now() - closed).toBeLessThan(1_000);
  });
});

test("a read that is stopped while it waits for room is not sent", async () => {
  let go: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    go = resolve;
  });
  const { server, client } = await started({
    answers: ({ path }) => (path === "/slow" ? held.then(() => "usual" as const) : "usual"),
  });
  await readerOf(client).sessionTimeout();
  const slow = Array.from({ length: 1_000 }, () => failure(readerOf(client).read({ name: "exists", path: "/slow" })));
  const stop = new AbortController();
  const told = failure(readerOf(client, { signal: stop.signal }).read({ name: "getData", path: "/a" }));
  await until(() => server.names().length === 1_001);
  stop.abort();
  expect((await told).message).toBe("The run was stopped.");
  go?.();
  await Promise.all(slow);
  await readerOf(client).read(ROOT);
  expect(server.names()).not.toContain("getData");
});

describe("a write that is stopped", () => {
  const stopping = async (script: Script, request: NodeWrite = CREATE, reason?: unknown) => {
    const { server, client } = await started(script);
    await readerOf(client).sessionTimeout();
    const stop = new AbortController();
    const told = failure(readerOf(client, { signal: stop.signal }).write(request));
    await until(() => server.names().length === 2);
    stop.abort(reason);
    return { server, client, told: await told };
  };
  /** Takes 30 ms for everything but the read of the open. */
  const late = async ({ name, path }: Sent): Promise<Scripted> => {
    if (name !== "exists" || path !== "/") await Bun.sleep(30);
    return "usual";
  };

  test("is told as carried out where it was, and the next request gets its own answer", async () => {
    const { server, client, told } = await stopping({ answers: late });
    expect(told).toEqual({ kind: "cancelled", message: "The run was stopped, and the write was carried out." });
    expect(server.nodes.nodes.has("/new")).toBe(true);
    expect(await readerOf(client).read({ name: "count", path: "/new" })).toBe(0);
    expect(server.connections).toBe(1);
  });

  test("is told so where its time was over", async () => {
    const { told } = await stopping({ answers: late }, CREATE, new DOMException("late", "TimeoutError"));
    expect(told).toEqual({
      kind: "timeout",
      message: "The run took too long and was stopped, and the write was carried out.",
    });
  });

  test("is told as refused where it was", async () => {
    const { told } = await stopping({ answers: late }, { ...CREATE, path: "/a" });
    expect(told).toEqual({ kind: "cancelled", message: "The run was stopped, and the server refused the write." });
  });

  test("is told as not known where the connection ends or no answer comes", async () => {
    const answers = async ({ name }: Sent): Promise<Scripted> => {
      if (name !== "create") return "usual";
      await Bun.sleep(20);
      return "close";
    };
    const message = `The run was stopped. ${MAYBE}`;
    const { server, told } = await stopping({ answers });
    expect(told).toEqual({ kind: "cancelled", message });
    expect(server.names().filter((name) => name === "create")).toHaveLength(1);
    const before = performance.now();
    const silent = await stopping({ answers: ({ name }) => (name === "create" ? "silent" : "usual") });
    expect(silent.told).toEqual({ kind: "cancelled", message });
    expect(performance.now() - before).toBeWithin(1_900, 2_600);
  });

  test("is not sent where it had not left", async () => {
    const { server, client } = await started({ answers: ({ path }) => (path === "/slow" ? "silent" : "usual") });
    await readerOf(client).sessionTimeout();
    const slow = Array.from({ length: 1_000 }, () => failure(readerOf(client).read({ name: "exists", path: "/slow" })));
    const stop = new AbortController();
    const told = failure(readerOf(client, { signal: stop.signal }).write(CREATE));
    await until(() => server.names().length === 1_001);
    stop.abort();
    expect(await told).toEqual({ kind: "cancelled", message: "The run was stopped. Nothing was sent." });
    server.send(reply(server.requests[1]?.xid ?? 0, -101));
    await slow[0];
    await Bun.sleep(20);
    expect(server.names()).not.toContain("create");
    server.drop();
    await Promise.all(slow);
  });
});

describe("a write whose connection ends", () => {
  test("is told as not known, and is not sent again", async () => {
    const { server, client } = await started({ answers: ({ name }) => (name === "create" ? "close" : "usual") });
    expect(await failure(readerOf(client).write(CREATE))).toEqual({
      kind: "connection",
      message: `The server closed the connection. ${MAYBE}`,
    });
    await readerOf(client).read(ROOT);
    expect(server.names().filter((name) => name === "create")).toHaveLength(1);
  });

  test("names the bound of the server where the value is large", async () => {
    const { client } = await started({ answers: ({ name }) => (name === "setData" ? "close" : "usual") });
    const write = (bytes: number) =>
      failure(readerOf(client).write({ name: "setData", path: "/a", data: Buffer.alloc(bytes), version: -1 }));
    expect((await write(900_001)).message).toBe(
      `The server closed the connection. The value may be larger than it takes (jute.maxbuffer, 1 MiB by default). ${MAYBE}`,
    );
    expect((await write(900_000)).message).toBe(`The server closed the connection. ${MAYBE}`);
  });

  test("is told as not sent where the connection ended while it waited for room", async () => {
    const { server, client } = await started({ answers: ({ path }) => (path === "/slow" ? "silent" : "usual") });
    await readerOf(client).sessionTimeout();
    const slow = Array.from({ length: 1_000 }, () => failure(readerOf(client).read({ name: "exists", path: "/slow" })));
    const told = failure(readerOf(client).write(CREATE));
    await until(() => server.names().length === 1_001);
    server.drop();
    expect(await told).toEqual({ kind: "connection", message: "The server closed the connection. Nothing was sent." });
    await Promise.all(slow);
    await Bun.sleep(20);
    expect(server.names()).not.toContain("create");
  });

  test("is told as not sent where 16 MiB wait before it to go out", async () => {
    const { server, client } = await started({
      answers: ({ path, socket }) => {
        if (path !== "/stall") return "usual";
        socket.pause();
        return "silent";
      },
    });
    const stall = failure(readerOf(client).read({ name: "exists", path: "/stall" }));
    await until(() => server.names().length === 2);
    const data = Buffer.alloc(1_048_576);
    const write = () => failure(readerOf(client).write({ name: "setData", path: "/a", data, version: -1 }));
    const writes = Array.from({ length: 60 }, write);
    await Bun.sleep(50);
    server.drop();
    const told = (await Promise.all(writes)).map(({ message }) => message.endsWith("Nothing was sent."));
    expect(told[0]).toBe(false);
    expect(told.at(-1)).toBe(true);
    expect(told.filter((unsent) => !unsent).length).toBeGreaterThanOrEqual(16);
    await stall;
  });

  test("is told by a close as well", async () => {
    const { server, client } = await started({ answers: ({ name }) => (name === "create" ? "silent" : "usual") });
    const told = failure(readerOf(client).write(CREATE));
    await until(() => server.names().includes("create"));
    void client.close();
    expect(await told).toEqual({ kind: "connection", message: `The connection was closed. ${MAYBE}` });
  });
});

describe("the bounds of a call", () => {
  const data = "x".repeat(700_000);
  const reads = (client: Client, bounds: { mib: number; values: number }) => {
    const reader = readerOf(client, { bounds });
    return () => failure(reader.read({ name: "getData", path: "/large" }));
  };

  test("hold for its answers together, and leave the connection for the next one", async () => {
    const { server, client } = await started({ nodes: new Nodes().plant("/large", { data }) });
    const next = reads(client, { mib: 1, values: 10 });
    expect((await next()).kind).toBe("none");
    expect(await next()).toEqual({
      kind: "byte-budget-refusal",
      message: "The answers to this call are larger than 1 MiB together.",
    });
    expect((await reads(client, { mib: 1, values: 10 })()).kind).toBe("none");
    expect(server.connections).toBe(1);
  });

  test("hold for the names of its lists", async () => {
    const nodes = new Nodes().plant("/a").plant("/b");
    const { client } = await started({ nodes });
    const reader = readerOf(client, { bounds: { mib: 1, values: 5 } });
    const list = () => failure(reader.read({ name: "getChildren", path: "/" }));
    expect((await list()).kind).toBe("none");
    expect(await list()).toEqual({
      kind: "byte-budget-refusal",
      message: "The answers to this call hold too many values.",
    });
  });
});
