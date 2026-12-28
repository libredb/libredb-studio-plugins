/**
 * A server that takes the connection and answers nothing, as Impala does with what it takes for the start of a long
 * message: each step of an open ends by itself, long before the call does, and says what is probably wrong.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { type Opening, open, refusalOf } from "../helpers/served";

const sockets = new Set<Socket>();
let server: Server;

beforeAll(async () => {
  server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    socket.resume();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterAll(() => {
  for (const socket of sockets) socket.destroy();
  server.close();
});

const CASES: readonly (readonly [string, Opening, string])[] = [
  [
    "a TLS greeting",
    { tls: { mode: "require" } },
    "The server did not answer the TLS greeting. It probably does not speak TLS on this port: choose SSL mode disable under SSL / TLS, or use the server's TLS port.",
  ],
  [
    "a login",
    {},
    "The server did not answer the login. It probably takes none: choose None (NOSASL), Impala's default. If this is the server's HTTP port, choose HTTP as Transport.",
  ],
  [
    "a first call without a login",
    { connection: { thriftAuth: "none", password: "" } },
    "The server did not answer. It probably expects a login: choose User and password. If this is the server's HTTP port, choose HTTP as Transport.",
  ],
];

test.concurrent.each(CASES)(
  "that never answers %s is told so",
  async (_name, opening, message) => {
    const { port } = server.address() as AddressInfo;
    const started = performance.now();
    expect((await refusalOf(open(port, { ...opening, deadlineMs: 60_000 }))).message).toBe(message);
    expect(performance.now() - started).toBeLessThan(12_000);
  },
  20_000,
);
