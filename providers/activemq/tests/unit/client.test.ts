/** The client against a fake bridge on a real socket: what a request holds, and what each way it can fail becomes. */
import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import { type AddressInfo, createServer } from "node:net";
import { REFUSED_LOOPBACK_PORT } from "@libredb/provider-sdk/testing";
import { type Client, createClient, valueOf } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { ActivemqError } from "../../src/errors";
import { type EngineId, PRODUCTS } from "../../src/product";
import { askArtemis, askClassic } from "../../src/requests";
import { BASIC, PASSWORD, USER_FIELDS } from "../helpers/credentials";
import { passThroughEgress } from "../helpers/egress";
import {
  type FakeBridge,
  type FakeBridgeOptions,
  html,
  list,
  ok,
  OPENED,
  type Page,
  refused,
} from "../helpers/fake-bridge";
import { atEnd, bridge } from "../helpers/session";

const BROKER = 'org.apache.activemq.artemis:broker="0.0.0.0"';
const QUEUE = { address: "a", routing: "anycast", queue: "q" } as const;
const QUEUES = askArtemis.queues(BROKER, 1);
const ADDRESSES = askArtemis.addresses(BROKER, 10_001);
const BROWSE = askArtemis.browse(BROKER, QUEUE, 1, 51, undefined);
const FILTERED = askArtemis.browse(BROKER, QUEUE, 1, 51, "n = 1");

async function clientOf(
  options: FakeBridgeOptions,
  connection: Record<string, string> = {},
  engine: EngineId = "artemis",
): Promise<{ client: Client; server: FakeBridge }> {
  const server = await bridge(options);
  const fields = { host: "127.0.0.1", port: server.port, ...USER_FIELDS, ...connection };
  const client = createClient(readConnectionOptions({ connection: fields }, PRODUCTS[engine]), passThroughEgress());
  atEnd(() => client.close());
  return { client, server };
}

const bounds = (timeoutMs = 5_000, signal = new AbortController().signal) => ({ signal, timeoutMs });

async function refusal(work: Promise<unknown>): Promise<ActivemqError> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof ActivemqError)) throw new Error(`expected a refusal, got ${String(error)}`);
  return error;
}
const said = async (work: Promise<unknown>) => {
  const { kind, message } = await refusal(work);
  return [kind, message];
};
const NOT_BRIDGE = ["connection", "The answer is not one of the broker's bridge."];

describe("a request", () => {
  test("goes to the one address, signed in, with the origin and saying who asks", async () => {
    const connection = { apiPath: "/mq/console/jolokia/", origin: "http://mq.example" };
    const { client, server } = await clientOf({ replies: { queues: ok("\u20ac") } }, connection);
    expect(await client.ask([QUEUES], bounds())).toEqual([{ value: "\u20ac" }]);
    const [{ url, headers, text }] = server.requests as [FakeBridge["requests"][number]];
    expect([url, text]).toEqual(["/mq/console/jolokia/", JSON.stringify(QUEUES.body)]);
    expect(headers).toMatchObject({
      authorization: `Basic ${BASIC}`,
      origin: "http://mq.example",
      accept: "application/json",
      "content-type": "application/json",
      "user-agent": "LibreDB-Studio",
    });
    expect(headers).not.toHaveProperty("cookie");
  });

  test("of several is one list, each answered in its place, a refusal among them as well", async () => {
    const no = refused(500, "x", "no luck");
    const { client, server } = await clientOf({ replies: { queues: list([]), addresses: no } });
    const [first, second] = await client.ask([QUEUES, ADDRESSES], bounds());
    expect(server.asked()).toEqual(["queues+addresses"]);
    expect(valueOf(first)).toBe('{"data":[],"count":0}');
    expect(() => valueOf(second)).toThrow("The broker refused to list the addresses: no luck");
    expect(() => valueOf(undefined)).toThrow("not one of the broker's bridge");
  });
});

describe("an answer that is none of the bridge's", () => {
  const one = JSON.stringify(ok(1));
  test.each([
    ["one reply too few", `[${one}]`],
    ["one too many", `[${one},${one},${one}]`],
    ["no list", one],
    ["a list in a list", `[${one},[${one}]]`],
    ["a reply that is none", `[${one},null]`],
    ["one without a status", `[${one},{"value":1}]`],
    ["one with another status", `[${one},{"status":"200","value":1}]`],
    ["one without a value", `[${one},{"status":200}]`],
    ["half an answer", `[${one},`],
    ["nothing", ""],
    ["a page", "<html></html>"],
  ])("%s", async (_what, body) => {
    const { client, server } = await clientOf({ page: { body } });
    expect(await said(client.ask([QUEUES, ADDRESSES], bounds()))).toEqual(NOT_BRIDGE);
    expect(server.requests).toHaveLength(1);
  });

  test("the member that stands twice counts once, and one a reader could trip over is a member", async () => {
    const { client, server } = await clientOf({ page: { body: '{"status":500,"status":200,"value":1,"value":2}' } });
    expect(await client.ask([QUEUES], bounds())).toEqual([{ value: 2 }]);
    server.page = { body: '{"__proto__":{"status":200,"value":1}}' };
    expect(await said(client.ask([QUEUES], bounds()))).toEqual(NOT_BRIDGE);
  });

  test("nested too deeply, a switch of protocols, an encoding nobody asked for", async () => {
    const { client, server } = await clientOf({ page: { body: `{"a":${"[".repeat(100_000)}` } });
    expect((await refusal(client.ask([QUEUES], bounds()))).message).toContain("nests deeper than 32 levels");
    const pages: readonly Page[] = [
      { status: 101, headers: { connection: "x" } },
      { headers: { "content-encoding": "br" }, body: "x" },
    ];
    for (const page of pages) {
      server.page = page;
      expect((await refusal(client.ask([QUEUES], bounds()))).kind).toBe("connection");
    }
  });

  test("a redirect is not followed, and the password goes nowhere else", async () => {
    const other = await bridge();
    const location = `http://127.0.0.1:${other.port}/console/jolokia/`;
    const { client, server } = await clientOf({ page: { status: 307, headers: { location } } });
    expect(await said(client.ask([QUEUES], bounds()))).toEqual([
      "connection",
      "No bridge answers under /console/jolokia, where Apache Artemis has it. Check Host and Port, and whether this is Apache ActiveMQ Classic. Behind a gateway, Bridge path is the whole path.",
    ]);
    expect(server.requests).toHaveLength(1);
    expect(other.sockets.dialled).toBe(0);
  });
});

describe("a request that ends early", () => {
  const stall = () => undefined;

  test("by its time, and a filter may still be at work", async () => {
    const { client } = await clientOf({ page: stall });
    expect(await said(client.ask([QUEUES], bounds(50)))).toEqual([
      "timeout",
      "The broker did not answer within 1 second.",
    ]);
    expect((await refusal(client.ask([BROWSE], { ...bounds(50), callMs: 30_000 }))).message).toBe(
      "The broker did not answer within 30 seconds.",
    );
    expect((await refusal(client.ask([FILTERED], { ...bounds(50), callMs: 30_000 }))).message).toBe(
      "The broker did not answer within 30 seconds. A filter reads the whole queue.",
    );
  });

  test("by its time over TLS at a port that waits for plain HTTP, and the first request says what to check", async () => {
    const silent = createServer((socket) => socket.on("error", () => undefined)).listen(0, "127.0.0.1");
    await once(silent, "listening");
    atEnd(() => silent.close());
    const connection = { host: "127.0.0.1", port: (silent.address() as AddressInfo).port, ...USER_FIELDS };
    const options = readConnectionOptions({ connection, tls: { mode: "require" } }, PRODUCTS.artemis);
    const client = createClient(options, passThroughEgress());
    atEnd(() => client.close());
    expect((await refusal(client.ask([askArtemis.open()], bounds(50)))).message).toBe(
      "The broker did not answer within 1 second. Check Host and Port, and that the port speaks TLS.",
    );
  });

  test("before it was sent", async () => {
    const { client, server } = await clientOf({});
    expect(await said(client.ask([QUEUES], { ...bounds(0), callMs: 30_000 }))).toEqual([
      "timeout",
      "The broker did not answer within 30 seconds.",
    ]);
    expect(await said(client.ask([QUEUES], bounds(5_000, AbortSignal.abort())))).toEqual([
      "cancelled",
      "The request was cancelled.",
    ]);
    client.close();
    expect(await said(client.ask([QUEUES], bounds()))).toEqual([
      "connection",
      "The connection was closed before the request was sent.",
    ]);
    expect(server.requests).toEqual([]);
  });

  test("by a cancel, which closes its socket, and the next request is answered", async () => {
    const stop = new AbortController();
    const { client, server } = await clientOf({
      page: () => {
        stop.abort();
        return undefined;
      },
    });
    expect((await refusal(client.ask([FILTERED], bounds(5_000, stop.signal)))).kind).toBe("cancelled");
    server.page = undefined;
    server.replies = { queues: list([]) };
    await client.ask([QUEUES], bounds());
    expect(server.sockets).toEqual({ dialled: 2, open: 1 });
  });

  test("by a broker that breaks off, and it is not sent again", async () => {
    const { client, server } = await clientOf({
      page: (_recorded, response) => {
        response.destroy();
        return undefined;
      },
    });
    expect((await refusal(client.ask([QUEUES], bounds()))).kind).toBe("connection");
    expect(server.requests).toHaveLength(1);
  });
});

describe("the sign-in", () => {
  test("of five sessions that open with a wrong password is sent once", async () => {
    const server = await bridge({ page: html(401) });
    const connection = { host: "127.0.0.1", port: server.port, ...USER_FIELDS };
    const open = async () => {
      const client = createClient(readConnectionOptions({ connection }, PRODUCTS.activemq), passThroughEgress());
      atEnd(() => client.close());
      return refusal(client.ask([askClassic.open()], bounds()));
    };
    const refusals = await Promise.all(Array.from({ length: 5 }, open));
    expect(server.requests).toHaveLength(1);
    expect(refusals.every(({ kind }) => kind === "authentication")).toBeTrue();
    expect(refusals.filter(({ message }) => message.startsWith("Nothing was sent"))).toHaveLength(4);
  });

  test("that is out holds up a request of an open session for a second at most, and one that opens until its own end", async () => {
    const { client, server } = await clientOf({ replies: { queues: list([]) } });
    server.page = (recorded, response) => {
      if (recorded.reads[0]?.id === "open") return undefined;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(list([])));
      return undefined;
    };
    const ending = new AbortController();
    let isOut = true;
    const first = refusal(client.ask([askArtemis.open()], bounds(30_000, ending.signal))).finally(() => {
      isOut = false;
    });
    const waiting = refusal(client.ask([askArtemis.open()], bounds(100)));
    expect(await client.ask([QUEUES], bounds(30_000))).toHaveLength(1);
    expect(isOut).toBeTrue();
    expect((await waiting).kind).toBe("timeout");
    ending.abort();
    expect((await first).kind).toBe("cancelled");
    expect(server.asked().filter((each) => each === "open")).toHaveLength(1);
  }, 20_000);

  test("of a new session goes on after a second where a look of another one is out", async () => {
    const connection = { user: "reader-of-a-long-look" };
    const { client, server } = await clientOf({ replies: { open: OPENED.artemis } }, connection);
    server.page = (recorded, response) => {
      if (recorded.reads[0]?.id === "browseWhere") return undefined;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(OPENED.artemis));
      return undefined;
    };
    const ending = new AbortController();
    const look = refusal(client.ask([FILTERED], bounds(30_000, ending.signal)));
    const fields = { host: "127.0.0.1", port: server.port, ...USER_FIELDS, ...connection };
    const other = createClient(readConnectionOptions({ connection: fields }, PRODUCTS.artemis), passThroughEgress());
    atEnd(() => other.close());
    expect(await other.ask([askArtemis.open()], bounds(10_000))).toHaveLength(1);
    ending.abort();
    expect((await look).kind).toBe("cancelled");
  }, 20_000);

  test("that the page of an address list turned away is sent again", async () => {
    const { client, server } = await clientOf({ page: html(403) }, {}, "activemq");
    await refusal(client.ask([askClassic.open()], bounds()));
    server.page = undefined;
    server.replies = { open: OPENED.activemq };
    expect(await client.ask([askClassic.open()], bounds())).toHaveLength(1);
  });
});

test("a failure of the network holds no password", async () => {
  const own = createClient(
    readConnectionOptions(
      { connection: { host: "127.0.0.1", port: REFUSED_LOOPBACK_PORT, ...USER_FIELDS } },
      PRODUCTS.artemis,
    ),
    passThroughEgress(),
  );
  const failed = await refusal(own.ask([QUEUES], bounds()));
  expect(failed.kind).toBe("connection");
  expect(failed.message).toEndWith("Check Host, Port and the network path, and whether the port speaks TLS.");
  for (const secret of [PASSWORD, BASIC]) expect(failed.stack).not.toContain(secret);
});

describe("the password", () => {
  const HIDDEN = "The answer repeats the password this connection signs in with, so it is not shown.";

  test("in any member of an answer, or in a name, keeps the answer back", async () => {
    const { client, server } = await clientOf({});
    for (const secret of [PASSWORD, BASIC]) {
      for (const reply of [
        ok(secret),
        ok({ [secret]: 1 }),
        ok(JSON.stringify({ data: [{ name: `x ${secret} y` }] })),
        { ...ok([]), request: { mbean: secret } },
      ]) {
        server.replies = { queues: reply };
        expect(await said(client.ask([QUEUES], bounds()))).toEqual(["connection", HIDDEN]);
      }
      server.replies = { queues: refused(500, "x", `you sent ${secret}`) };
      const { message } = await refusal(client.ask([QUEUES], bounds()));
      expect(message).not.toContain(secret);
    }
  });

  test("is found where it stands as JSON inside of JSON", async () => {
    const password = 'aB3"dEf6\\gH9&j';
    const { client } = await clientOf({ replies: { queues: ok(JSON.stringify({ sent: password })) } }, { password });
    expect(await said(client.ask([QUEUES], bounds()))).toEqual(["connection", HIDDEN]);
  });
});

test("an answer with too much in it says what makes it smaller, where a person can", async () => {
  const { client, server } = await clientOf({ page: { body: `[${"1,".repeat(1_000_001)}1]` } });
  const parts = "The answer holds more than 1,000,000 values, the most one request may take.";
  const less = "Lower limit, or pick messages with where.";
  expect(await said(client.ask([QUEUES], bounds(20_000)))).toEqual(["byte-budget-refusal", parts]);
  expect(await said(client.ask([BROWSE], bounds(20_000)))).toEqual(["byte-budget-refusal", `${parts} ${less}`]);
  server.page = { body: `"${"x".repeat(32 * 1_048_576)}"` };
  expect(await said(client.ask([FILTERED], bounds(20_000)))).toEqual([
    "byte-budget-refusal",
    `The answer is larger than 32 MiB. ${less}`,
  ]);
});
