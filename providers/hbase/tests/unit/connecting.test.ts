/**
 * A write that is stopped, or whose session is closed, while its connection is still being made: it never arrives, and
 * is told as not sent. Each case holds the connection at one place, stops there, and lets it go on afterwards.
 *
 * And one whose connection breaks in TLS once it was sent, which leaves open what became of it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import type { HBaseRequest } from "../../src/requests";
import { loopbackEgress } from "../helpers/egress";
import { callContext, refusalOf } from "../helpers/served";
import { session, startServer } from "../helpers/session";
import { makeTlsMaterial } from "../helpers/tls-material";

const MATERIAL = makeTlsMaterial();
/** How long a connection goes on being made after the stop, and how long a write is then given to arrive. */
const HELD_MS = 40;
const ARRIVES_MS = 80;

const WRITES: readonly (readonly [string, HBaseRequest])[] = [
  [
    "a put",
    {
      name: "put",
      table: "orders",
      row: Buffer.from("r"),
      column: Buffer.from("d:q"),
      value: Buffer.from("1"),
      timestamp: undefined,
    },
  ],
  ["a deletion", { name: "delete", table: "orders", row: Buffer.from("r"), column: undefined }],
];
const PLACES = ["lookup", "connect", "TLS handshake"] as const;

const ended: (() => unknown)[] = [];
afterEach(async () => {
  for (const end of ended.splice(0).reverse()) {
    // oxlint-disable-next-line no-await-in-loop -- a client is closed before its server.
    await end();
  }
});

/** The runtimes hand a request its socket, which looks up and connects, a turn after the lookup was asked. */
const socketGiven = async (): Promise<void> => {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
};

type Lookup = ReturnType<SocketEgress["lookup"]>;
type Resolve = (hostname: string, options: object, callback: (...args: unknown[]) => void) => void;

/** An egress service that calls `there` while a connection waits for its lookup, or as it begins to connect. */
function egressThat(place: "lookup" | "connect", there: () => void): SocketEgress {
  const loopback = loopbackEgress();
  return {
    lookup: (host) => {
      const answer = loopback.lookup(host) as unknown as Resolve;
      const held: Resolve = (hostname, options, callback) => {
        void socketGiven().then(async () => {
          if (place === "lookup") {
            there();
            await Bun.sleep(HELD_MS);
          }
          answer(hostname, options, callback);
          if (place === "connect") there();
        });
      };
      return held as unknown as Lookup;
    },
  };
}

/** A way to `port` that calls `there` at a connection's first bytes, which begin its handshake, and then passes them on. */
async function relayTo(port: number, there: () => void, joined?: (client: Socket) => void): Promise<number> {
  const sockets: Socket[] = [];
  const relay = createServer((from) => {
    const to = connect(port, "127.0.0.1");
    sockets.push(from, to);
    joined?.(from);
    for (const each of [from, to]) each.on("error", () => undefined);
    from.once("data", (hello) => {
      from.pause();
      there();
      setTimeout(() => {
        to.write(hello);
        from.pipe(to);
      }, HELD_MS);
    });
    to.pipe(from);
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  ended.push(() => {
    for (const each of sockets) each.destroy();
    relay.close();
  });
  return (relay.address() as AddressInfo).port;
}

/** A client whose connections call `there` at `place`, and the server behind it. */
async function heldAt(place: (typeof PLACES)[number], there: () => void) {
  const secure = place === "TLS handshake";
  const server = await startServer(secure ? MATERIAL.server : undefined);
  server.seed("orders", "r", "d:q", "0");
  const port = secure ? await relayTo(server.port, there) : server.port;
  const egress = secure ? loopbackEgress() : egressThat(place, there);
  const options = readConnectionOptions({
    connection: { host: "localhost", port },
    ...(secure ? { tls: { mode: "verify-full", caCert: MATERIAL.ca } } : {}),
  });
  const client = createClient(options, egress, false);
  ended.push(() => client.close());
  return { server, client };
}

/** What `sending` was refused with, or its answer. */
const failure = (sending: Promise<unknown>): Promise<unknown> => sending.catch((error: unknown) => error);

describe.each(PLACES)("during the %s of its connection", (place) => {
  test.each(WRITES)("%s that is stopped is never sent", async (_name, request) => {
    const stop = new AbortController();
    const { server, client } = await heldAt(place, () => stop.abort());
    const started = performance.now();
    expect(await failure(client.send(request, { signal: stop.signal, timeoutMs: 10_000 }))).toMatchObject({
      kind: "cancelled",
      fate: "not-written",
      message: "The request was cancelled. Nothing was written.",
    });
    expect(performance.now() - started).toBeLessThan(1_000);
    await Bun.sleep(HELD_MS + ARRIVES_MS);
    expect(server.writes()).toBe(0);
    expect(server.tables.get("orders")?.cells.map(({ value }) => String(value))).toEqual(["0"]);
  });

  test.each(WRITES)("%s whose session is closed is never sent, and told so", async (_name, request) => {
    let close = (): void => undefined;
    const { server, client } = await heldAt(place, () => close());
    close = () => client.close();
    const { signal } = new AbortController();
    expect(await failure(client.send(request, { signal, timeoutMs: 10_000 }))).toMatchObject({
      kind: "connection",
      fate: "not-written",
      message: "The connection was closed before the request was sent. Nothing was written.",
    });
    await Bun.sleep(HELD_MS + ARRIVES_MS);
    expect(server.writes()).toBe(0);
  });

  test.each(WRITES)("%s that nothing stops arrives once", async (_name, request) => {
    let reached = 0;
    const { server, client } = await heldAt(place, () => (reached += 1));
    await client.send(request, { signal: new AbortController().signal, timeoutMs: 10_000 });
    expect([reached, server.writes()]).toEqual([1, 1]);
  });
});

describe.each([
  ["bytes that are no record", Buffer.from("HTTP/1.1 502 Bad Gateway\r\n\r\n")],
  ["a record of another key", Buffer.from([0x17, 3, 3, 0, 32, ...Array<number>(32).fill(7)])],
  ["a record over the longest", Buffer.from([0x17, 3, 3, 0xff, 0xff, ...Array<number>(64).fill(7)])],
])("TLS that breaks by %s", (_name, bytes) => {
  test.each(WRITES)("behind %s leaves open what became of it", async (_write, request) => {
    const server = await startServer(MATERIAL.server);
    server.seed("orders", "r", "d:q", "0");
    let toClient: Socket | undefined;
    const port = await relayTo(
      server.port,
      () => undefined,
      (client) => (toClient = client),
    );
    server.take = () => {
      toClient?.write(bytes);
      return null;
    };
    const tls = { mode: "verify-full", caCert: MATERIAL.ca } as const;
    const options = readConnectionOptions({ connection: { host: "localhost", port }, tls });
    const client = createClient(options, loopbackEgress(), false);
    ended.push(() => client.close());
    const sending = client.send(request, { signal: new AbortController().signal, timeoutMs: 2_000 });
    expect(await failure(sending)).toMatchObject({ kind: "connection", fate: "unknown" });
    expect(server.writes()).toBe(1);
  });
});

describe.each([
  ["a cancel alone", ["cancel"]],
  ["an abort alone", ["abort"]],
  ["an abort, then a cancel", ["abort", "cancel"]],
  ["a cancel, then an abort", ["cancel", "abort"]],
] as const)("a run stopped by %s during the lookup", (_name, order) => {
  test.each(["put 'orders', 'r', 'd:q', '1'", "deleteall 'orders', 'r', 'd:q'", "deleteall 'orders', 'r'"])(
    "does not send %s",
    async (statement) => {
      // The write has a connection of its own, made once its table was looked at.
      let there = (): void => undefined;
      const arrives = { write: false };
      const open = await session({
        seed: (server) => server.seed("orders", "r", "d:q", "0"),
        // A name, since an address is not looked up.
        connection: { host: "localhost" },
        egress: egressThat("lookup", () => {
          if (arrives.write) there();
        }),
      });
      open.server.take = ({ path }) => {
        if (path.endsWith("/*")) arrives.write = true;
        return undefined;
      };
      const stop = new AbortController();
      there = () => {
        for (const step of order) {
          if (step === "abort") stop.abort();
          else void open.provider.console?.cancel?.(open.handle, { runId: "one" }, callContext());
        }
      };
      expect(await refusalOf(open.run(statement, undefined, "one", { signal: stop.signal }))).toEqual({
        kind: "cancelled",
        message: "The request was cancelled. Nothing was written.",
      });
      await Bun.sleep(HELD_MS + ARRIVES_MS);
      expect(arrives.write).toBe(true);
      expect(open.server.writes()).toBe(0);
    },
  );
});
