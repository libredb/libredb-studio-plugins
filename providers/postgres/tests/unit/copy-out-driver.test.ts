/**
 * The refusal of a `COPY ... TO STDOUT` over the real `pg` driver, against a local server that speaks the few messages
 * it needs: `NoticeKeepingClient` reads the driver's own `copyOutResponse` and `readyForQuery` events, which the fake
 * drivers of the other tests emit by hand, so only this test sees a driver that stops sending them.
 */
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import { PostgresSession } from "../../src/session";
import { openContext } from "../helpers/open-context";

/** One backend message: its type byte, its length and its body. */
function message(type: string, body: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0, "latin1");
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}
const AUTHENTICATED = message("R", Buffer.alloc(4));
const READY = message("Z", Buffer.from("I"));
const ENDED = message("C", Buffer.from("SELECT 0\0"));
/** CopyOutResponse, one CopyData row, CopyDone and the command tag, as PostgreSQL answers `COPY (SELECT 77) TO STDOUT`. */
const COPIED_OUT = Buffer.concat([
  message("H", Buffer.from([0, 0, 1, 0, 0])),
  message("d", Buffer.from("77\n")),
  message("c"),
  message("C", Buffer.from("COPY 1\0")),
]);

let server: Server | undefined;
const sockets = new Set<Socket>();

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

/** A server that takes any startup message and answers a COPY with its rows and every other statement with none. */
async function listen(): Promise<number> {
  const listening = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    let started = false;
    let pending: Buffer = Buffer.alloc(0);
    let parsed = "";
    const answerOf = (sql: string) => (sql.startsWith("COPY") ? COPIED_OUT : ENDED);
    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, Buffer.from(chunk)]);
      // The startup message has no type byte; every later one opens with it.
      for (let at = started ? 1 : 0; pending.length >= at + 4; at = 1) {
        const size = at + pending.readInt32BE(at);
        if (pending.length < size) return;
        const type = started ? String.fromCharCode(pending[0] ?? 0) : "startup";
        const body = pending.toString("utf8", at + 4, size);
        pending = pending.subarray(size);
        started = true;
        if (type === "startup") socket.write(Buffer.concat([AUTHENTICATED, READY]));
        else if (type === "Q") socket.write(Buffer.concat([answerOf(body), READY]));
        else if (type === "P") parsed = body.split("\0")[1] ?? "";
        else if (type === "E") socket.write(answerOf(parsed));
        else if (type === "S") socket.write(READY);
      }
    });
  });
  server = listening;
  await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
  return (listening.address() as AddressInfo).port;
}

test("a COPY TO STDOUT is refused over the driver's own events, and the next statement is not", async () => {
  const port = await listen();
  const session = new PostgresSession(
    openContext({ host: "db.example.test", port, user: "reader", password: randomUUID(), database: "app" }),
  );
  await session.connect();
  try {
    await expect(session.query("COPY (SELECT 77) TO STDOUT")).rejects.toThrow(/COPY \.\.\. TO STDOUT/);
    expect((await session.query("SELECT 1 WHERE false")).rows).toEqual([]);
  } finally {
    await session.disconnect();
  }
});
