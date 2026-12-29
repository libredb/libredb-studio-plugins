/** The one socket of a session: whom it asks before it dials, and how each way it can fail is told. */
import { afterEach, expect, jest, test } from "bun:test";
import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import type { Endpoint } from "../../src/connection-options";
import { dial } from "../../src/dial";
import { NO_EGRESS_SERVICE } from "../../src/egress";
import { type IotdbError, toThrown } from "../../src/errors";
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

async function failure(...args: Parameters<typeof dial>): Promise<IotdbError> {
  const socket = await dial(...args).catch((error: unknown) => error as IotdbError);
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
  expect((await failure(at(closing.port, { tls: TLS }), loopbackEgress(), soon())).message).toStartWith(
    "The server closed the connection at the TLS greeting. It probably does not speak TLS on this port",
  );
  const talking = await listen((socket) => socket.once("data", () => socket.end("HTTP/1.1 400 Bad Request\r\n\r\n")));
  expect((await failure(at(talking.port, { tls: TLS }), loopbackEgress(), soon())).message).toStartWith(
    "The server does not speak TLS on this port",
  );
  expect([closing.sockets.length, talking.sockets.length]).toEqual([1, 1]);
});

test("a server that never takes the connection is given up after eight seconds", async () => {
  const waiting = { lookup: () => (() => {}) as never };
  jest.useFakeTimers();
  try {
    const silent = failure(at(1), waiting, new AbortController().signal);
    jest.advanceTimersByTime(8_000);
    expect((await silent).message).toStartWith("db.example:1 could not be reached");
  } finally {
    jest.useRealTimers();
  }
});

test("a TLS greeting nobody answers is given up after eight seconds, or with the call", async () => {
  const listened = await listen();
  const { port } = listened;
  expect(await failure(at(port, { tls: TLS }), loopbackEgress(), AbortSignal.timeout(50))).toMatchObject({
    kind: "timeout",
  });
  // The end of a socket that was given up reaches the server.
  const [given] = listened.sockets;
  given!.resume();
  while (!given!.destroyed) await Bun.sleep(1);
  jest.useFakeTimers();
  try {
    const greeted = listened.sockets.length + 1;
    const silent = failure(at(port, { tls: TLS }), loopbackEgress(), new AbortController().signal);
    while (listened.sockets.length < greeted) await new Promise((resolve) => setImmediate(resolve));
    jest.advanceTimersByTime(8_000);
    expect((await silent).message).toStartWith("The server did not answer the TLS greeting.");
  } finally {
    jest.useRealTimers();
  }
});
