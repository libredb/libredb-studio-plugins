/** The one socket of a session: whom it asks before it dials, and how each way it can fail is told. */
import { afterEach, expect, spyOn, test } from "bun:test";
import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import type { Endpoint } from "../../src/connection-options";
import { dial } from "../../src/dial";
import { NO_EGRESS_SERVICE } from "../../src/egress";
import { type IgniteError, SERVER_WITHOUT_TLS, toThrown } from "../../src/errors";
import { hastened } from "../helpers/clock";
import { loopbackEgress, throwingEgress } from "../helpers/egress";

const servers: { server: Server; sockets: Socket[] }[] = [];
afterEach(() => {
  for (const { server, sockets } of servers.splice(0)) {
    server.close();
    for (const socket of sockets) socket.destroy();
  }
});

async function listen(serve: (socket: Socket) => void = () => {}) {
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
    serve(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push({ server, sockets });
  return { port: (server.address() as AddressInfo).port, sockets };
}

const at = (port: number, more: Partial<Endpoint> = {}): Endpoint => ({
  host: "db.example",
  port,
  display: `db.example:${port}`,
  tls: null,
  ...more,
});
const TLS = { rejectUnauthorized: true, identity: "db.example" };

async function failure(...args: Parameters<typeof dial>): Promise<IgniteError> {
  const socket = await dial(...args).catch((error: unknown) => error as IgniteError);
  if (socket instanceof Error) return socket;
  throw new Error("the socket opened");
}

const soon = (): AbortSignal => AbortSignal.timeout(5_000);

test("a socket goes where the egress service says, asked by the connection's own host", async () => {
  const { port, sockets } = await listen();
  const egress = loopbackEgress();
  const socket = await dial(at(port), egress, soon());
  expect([egress.asked, egress.resolved]).toEqual([["db.example"], ["db.example"]]);
  await Bun.sleep(10);
  expect(sockets).toHaveLength(1);
  socket.destroy();
});

test("a call without the service, and one that is over, dial nothing", async () => {
  const { port, sockets } = await listen();
  expect((await failure(at(port), undefined, soon())).message).toBe(NO_EGRESS_SERVICE);
  expect(await failure(at(port), loopbackEgress(), AbortSignal.abort())).toMatchObject({ kind: "cancelled" });
  await Bun.sleep(10);
  expect(sockets).toEqual([]);
});

test("a refusal of the service leaves as the very object, thrown at once or from the lookup", async () => {
  const { port } = await listen();
  const refusal = new Error("this address is not allowed");
  expect(toThrown(await failure(at(port), throwingEgress(refusal), soon()))).toBe(refusal);
  const later = {
    lookup: () => ((_: string, __: unknown, callback: (error: Error) => void) => callback(refusal)) as never,
  };
  expect(toThrown(await failure(at(port), later, soon()))).toBe(refusal);
});

test("a name nobody knows and a port nobody listens on are told apart", async () => {
  const unknown = Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND", syscall: "getaddrinfo" });
  const nowhere = {
    lookup: () => ((_: string, __: unknown, callback: (error: Error) => void) => callback(unknown)) as never,
  };
  expect(await failure(at(1), nowhere, soon())).toMatchObject({
    kind: "connection",
    message: "db.example:1 could not be reached: check Host, Port and the network between.",
  });
  const { port } = await listen();
  servers.pop()!.server.close();
  await Bun.sleep(10);
  expect((await failure(at(port), loopbackEgress(), soon())).message).toStartWith("Nothing listens on");
});

test("a server without TLS is told as one, and nothing is tried again in the clear", async () => {
  const closing = await listen((socket) => socket.once("data", () => socket.end()));
  expect((await failure(at(closing.port, { tls: TLS }), loopbackEgress(), soon())).message).toBe(SERVER_WITHOUT_TLS);
  const talking = await listen((socket) => socket.once("data", () => socket.end("HTTP/1.1 400 Bad Request\r\n\r\n")));
  expect((await failure(at(talking.port, { tls: TLS }), loopbackEgress(), soon())).message).toBe(SERVER_WITHOUT_TLS);
  expect([closing.sockets.length, talking.sockets.length]).toEqual([1, 1]);
});

test("a TLS greeting nobody answers is given up after eight seconds, or with the call", async () => {
  const { port } = await listen();
  expect(await failure(at(port, { tls: TLS }), loopbackEgress(), AbortSignal.timeout(50))).toMatchObject({
    kind: "timeout",
  });
  const silent = () => failure(at(port, { tls: TLS }), loopbackEgress(), AbortSignal.timeout(20_000));
  expect((await hastened(8_000, silent)).message).toBe(SERVER_WITHOUT_TLS);
});

test("a socket that is given up is closed on both sides, and no timer goes on", async () => {
  const { port, sockets } = await listen((socket) => socket.resume());
  const silent = (signal: AbortSignal) => () => failure(at(port, { tls: TLS }), loopbackEgress(), signal);
  await silent(AbortSignal.timeout(50))();
  await hastened(8_000, silent(AbortSignal.timeout(20_000)));
  expect(sockets).toHaveLength(2);
  // oxlint-disable-next-line no-await-in-loop -- looked at again until it is so.
  for (let waited = 0; sockets.some(({ closed }) => !closed) && waited < 500; waited += 5) await Bun.sleep(5);
  expect(sockets.map(({ closed }) => closed)).toEqual([true, true]);
});

test("a call that ends before the name is looked up opens nothing afterwards", async () => {
  const { port, sockets } = await listen();
  const { promise: looked, resolve: answer } = Promise.withResolvers<void>();
  const slow = {
    lookup: () =>
      ((_: string, { all }: { all?: boolean }, callback: (...args: unknown[]) => void) => {
        void looked.then(() =>
          all === true ? callback(null, [{ address: "127.0.0.1", family: 4 }]) : callback(null, "127.0.0.1", 4),
        );
      }) as never,
  };
  const timers = spyOn(globalThis, "setTimeout");
  try {
    const controller = new AbortController();
    const over = failure(at(port, { tls: TLS }), slow, controller.signal);
    controller.abort();
    expect(await over).toMatchObject({ kind: "cancelled" });
    answer();
    await Bun.sleep(30);
    expect(sockets.filter(({ closed }) => !closed)).toEqual([]);
    expect(timers.mock.calls.filter(([, ms]) => ms === 8_000)).toHaveLength(1);
  } finally {
    timers.mockRestore();
  }
});
