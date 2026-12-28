/**
 * The switch to ISO over the real `pg` driver and its pool, against a local server that names a `DateStyle` as
 * PostgreSQL does and records every text it receives: the fake drivers of the other tests hand a client out at once, so
 * only this test sees what the first statement waits for and whose error a failure becomes.
 */
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import { PostgresSession } from "../../src/session";
import { openContext } from "../helpers/open-context";

const ASK_FOR_ISO = "SET datestyle TO ISO";

/** One backend message: its type byte, its length and its body, each of its fields ended by a zero byte. */
function message(type: string, ...fields: string[]): Buffer {
  const body = Buffer.from(fields.map((field) => `${field}\0`).join(""));
  const head = Buffer.alloc(5);
  head.write(type, 0, "latin1");
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}
const AUTHENTICATED = message("R", "\0\0\0");
/** ReadyForQuery, outside a transaction. */
const READY = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);
const DONE = Buffer.concat([message("C", "SET"), READY]);
const raised = (severity: string, code: string, text: string) =>
  message("E", `S${severity}`, `C${code}`, `M${text}`, "");

let server: Server | undefined;
const sockets = new Set<Socket>();

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

/** A server of `style` whose answer to the question for ISO is `answer`; it answers every other text at once. */
async function listen(style: string, answer: (socket: Socket) => void) {
  const received: string[] = [];
  const listening = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    let started = false;
    let pending: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, Buffer.from(chunk)]);
      // The startup message has no type byte; every later one opens with it.
      for (let at = started ? 1 : 0; pending.length >= at + 4; at = 1) {
        const size = at + pending.readInt32BE(at);
        if (pending.length < size) return;
        const type = started ? String.fromCharCode(pending[0] ?? 0) : "startup";
        const text = pending.toString("utf8", at + 4, size - 1);
        pending = pending.subarray(size);
        started = true;
        if (type === "startup") socket.write(Buffer.concat([AUTHENTICATED, message("S", "DateStyle", style), READY]));
        if (type !== "Q") continue;
        received.push(text);
        if (text === ASK_FOR_ISO) answer(socket);
        else socket.write(DONE);
      }
    });
  });
  server = listening;
  await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
  const { port } = listening.address() as AddressInfo;
  const session = new PostgresSession(
    openContext({ host: "db.example.test", port, user: "reader", password: randomUUID(), database: "app" }),
  );
  return { session, received };
}

test("the first statement of a session waits until the server has switched it to ISO", async () => {
  const asked = Promise.withResolvers<Socket>();
  const { session, received } = await listen("SQL, DMY", asked.resolve);
  const connected = session.connect();
  const socket = await asked.promise;
  await Bun.sleep(20);
  expect(received).toEqual([ASK_FOR_ISO]);

  socket.write(DONE);
  await connected;
  expect(received.length).toBeGreaterThan(1);
  await session.disconnect();
});

test.each([
  ["ends the session at it, as a pooler with no free server does", "FATAL", "08P01", "query_wait_timeout"],
  ["refuses it", "ERROR", "42501", 'permission denied to set parameter "DateStyle"'],
])("where the server %s, the caller reads why and nothing else is sent", async (_what, severity, code, text) => {
  const { session, received } = await listen("German, DMY", (socket) => {
    const error = raised(severity, code, text);
    if (severity === "FATAL") socket.end(error);
    else socket.write(Buffer.concat([error, READY]));
  });
  await expect(session.connect()).rejects.toThrow(text);
  expect(received).toEqual([ASK_FOR_ISO]);
});

test("a server that writes ISO is asked nothing", async () => {
  const { session, received } = await listen("ISO, DMY", () => {});
  await session.connect();
  expect(received).not.toContain(ASK_FOR_ISO);
  await session.disconnect();
});
