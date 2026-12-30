/** The one socket of a session: whom it asks before it dials, and how each way it can fail is told. */
import { afterEach, expect, spyOn, test } from "bun:test";
import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import { createServer as createTlsServer, type TLSSocket } from "node:tls";
import type { Endpoint } from "../../src/connection-options";
import { dial } from "../../src/dial";
import { NO_EGRESS_SERVICE } from "../../src/egress";
import { type ExasolError, toThrown } from "../../src/errors";
import { loopbackEgress, throwingEgress } from "../helpers/egress";
import { MATERIAL } from "../helpers/fake-exasol";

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
  tls: { rejectUnauthorized: true, identity: "db.example" },
  ...more,
});

async function failure(...args: Parameters<typeof dial>): Promise<ExasolError> {
  const socket = await dial(...args).catch((error: unknown) => error as ExasolError);
  if (socket instanceof Error) return socket;
  throw new Error("the socket opened");
}

const soon = (): AbortSignal => AbortSignal.timeout(5_000);

test("a socket goes where the egress service says, asked by the connection's own host, once its TLS is done", async () => {
  const sockets: TLSSocket[] = [];
  const server = createTlsServer(MATERIAL.server, (socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push({ server, sockets });
  const { port } = server.address() as AddressInfo;
  const egress = loopbackEgress();
  const tls = { rejectUnauthorized: true, ca: Buffer.from(MATERIAL.ca), identity: "localhost" };
  const socket = await dial(at(port, { tls }), egress, soon());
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
  expect((await failure(at(closing.port), loopbackEgress(), soon())).message).toStartWith(
    "The server does not speak TLS on this port",
  );
  const talking = await listen((socket) => socket.once("data", () => socket.end("HTTP/1.1 400 Bad Request\r\n\r\n")));
  expect((await failure(at(talking.port), loopbackEgress(), soon())).message).toStartWith(
    "The server does not speak TLS on this port",
  );
  expect([closing.sockets.length, talking.sockets.length]).toEqual([1, 1]);
});

test("a TLS greeting nobody answers is given up after eight seconds, or with the call", async () => {
  const { port } = await listen();
  expect(await failure(at(port), loopbackEgress(), AbortSignal.timeout(50))).toMatchObject({ kind: "timeout" });
  const real = globalThis.setTimeout;
  const set = spyOn(globalThis, "setTimeout").mockImplementation(((work: () => void, ms: number) =>
    real(work, ms === 8_000 ? 100 : ms)) as never);
  try {
    expect((await failure(at(port), loopbackEgress(), new AbortController().signal)).message).toStartWith(
      "The server does not speak TLS on this port",
    );
  } finally {
    set.mockRestore();
  }
});
