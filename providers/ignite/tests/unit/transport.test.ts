/** The messages of one connection: whose answer each is, how one is cut, and what a request that was given up left. */
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { DialedSocket } from "../../src/dial";
import { ConnectionLostError, IgniteError } from "../../src/errors";
import { createTransport, type Transport } from "../../src/transport";
import { replayed, SERVERS } from "../helpers/captures";
import { framed, i32, i64, text, WELCOME } from "../helpers/fake-ignite";

const UNREADABLE = "connection: Ignite sent a message this package cannot read.";
const CLOSED = new IgniteError("connection", "closed");

interface Line {
  readonly transport: Transport;
  readonly socket: EventEmitter;
  readonly written: Buffer[];
  /** What the socket has taken and not told yet. */
  readonly waiting: (() => void)[];
  readonly destroyed: () => number;
  readonly came: (...bytes: readonly Buffer[]) => void;
}

/** A transport on a socket of the test's own; `eager` tells each write as gone at once. */
function line(eager = true): Line {
  const written: Buffer[] = [];
  const waiting: (() => void)[] = [];
  let destroyed = 0;
  const socket = Object.assign(new EventEmitter(), {
    write(bytes: Buffer, gone?: () => void) {
      written.push(bytes);
      if (gone === undefined) return true;
      if (eager) gone();
      else waiting.push(gone);
      return true;
    },
    destroy() {
      destroyed += 1;
    },
  });
  return {
    transport: createTransport(socket as unknown as DialedSocket),
    socket,
    written,
    waiting,
    destroyed: () => destroyed,
    came: (...bytes) => socket.emit("data", Buffer.concat(bytes)),
  };
}

async function greeted(eager = true): Promise<Line> {
  const made = line(eager);
  const welcome = made.transport.greet(Buffer.from([1]));
  made.came(framed(WELCOME));
  await welcome;
  made.written.length = 0;
  return made;
}

const told = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    (answer) => answer,
    (error: unknown) => (error instanceof IgniteError ? `${error.kind}: ${error.message}` : error),
  );
const request = (id: bigint): Buffer => i64(id);
const answer = (id: number, flags: number, body: Buffer): Buffer =>
  framed(Buffer.concat([i64(id), Buffer.from([flags & 0xff, flags >> 8]), body]));
const left = async (work: Promise<unknown>): Promise<string> => {
  const reader = (await work) as { left: number; take(size: number): Buffer };
  return reader.take(reader.left).toString();
};

describe("an answer", () => {
  test("goes to the request it names, in whatever order they come", async () => {
    const { transport, came, written } = await greeted();
    const [first, second] = [transport.ask(request), transport.ask(request)];
    expect(written).toEqual([i64(1), i64(2)]);
    came(answer(2, 0, Buffer.from("two")), answer(1, 0, Buffer.from("one")));
    expect([await left(first), await left(second)]).toEqual(["one", "two"]);
  });

  test("of a server is read wherever its bytes are cut", async () => {
    for (const server of SERVERS) {
      const captured = replayed(server, "SELECT NULL") as { body: Buffer };
      const bytes = answer(1, 0, captured.body);
      for (let cut = 1; cut < bytes.length; cut += 1) {
        // oxlint-disable-next-line no-await-in-loop -- one connection after the other.
        const { transport, came } = await greeted();
        const asked = transport.ask(request);
        const next = transport.ask(request);
        came(bytes.subarray(0, cut));
        came(bytes.subarray(cut), answer(2, 0, Buffer.from("x")));
        // oxlint-disable-next-line no-await-in-loop -- as above.
        expect(await left(asked)).toBe(captured.body.toString());
        // oxlint-disable-next-line no-await-in-loop -- as above.
        expect(await left(next)).toBe("x");
      }
    }
  });

  test("states a refusal, and a change of the cluster in front of either", async () => {
    const { transport, came } = await greeted();
    const refused = transport.ask(request);
    came(answer(1, 1, Buffer.concat([i32(5), text("no")])));
    expect(await refused).toEqual({ status: 5, message: "no" });
    const changed = transport.ask(request);
    came(answer(2, 2, Buffer.concat([Buffer.alloc(12), Buffer.from("rows")])));
    expect(await left(changed)).toBe("rows");
    const both = transport.ask(request);
    came(answer(3, 3, Buffer.concat([Buffer.alloc(12), i32(6), text("gone")])));
    expect(await both).toEqual({ status: 6, message: "gone" });
  });

  test.each<readonly [string, Buffer]>([
    ["nobody asked for", answer(9, 0, Buffer.from("x"))],
    ["with the flag 4", answer(1, 4, Buffer.from("x"))],
    ["with the flag 8", answer(1, 8, Buffer.from("x"))],
    ["that ends inside a refusal", answer(1, 1, i32(5))],
    ["with bytes behind its refusal", answer(1, 1, Buffer.concat([i32(5), text("no"), Buffer.from([0])]))],
    ["of a length below zero", i32(-1)],
    ["without a byte", i32(0)],
    ["shorter than its head", framed(Buffer.alloc(9))],
    ["of another protocol", Buffer.from("HTTP/1.1 400 Bad Request\r\n\r\n").fill(0xff, 0, 4)],
  ])("%s ends the connection, sent alone, in two parts and with another behind it", async (_, bytes) => {
    const follower = answer(2, 0, Buffer.from("two"));
    /* oxlint-disable no-await-in-loop -- one connection after the other. */
    for (const chunks of [[bytes], [bytes.subarray(0, 3), bytes.subarray(3)], [bytes, follower]]) {
      const { transport, came, destroyed } = await greeted();
      const [first, second] = [told(transport.ask(request)), told(transport.ask(request))];
      for (const chunk of chunks) came(chunk);
      expect(await first).toBe(UNREADABLE);
      // An answer that names its request fails that one, and ends the connection behind it.
      if (chunks[1] !== follower) expect(await second).toBe(UNREADABLE);
      expect(destroyed()).toBe(1);
      expect(await told(transport.ask(request))).toBe(UNREADABLE);
    }
    /* oxlint-enable no-await-in-loop */
  });

  test("larger than 64 MB is named with what to do, before any of it is held", async () => {
    const { transport, came } = await greeted();
    const asked = told(transport.ask(request));
    came(i32(0x7fffffff));
    expect(await asked).toBe(
      "query: One part of the result has 2,048 MB, more than the 64 MB this package takes at a time. Name fewer columns, or cut long ones with SUBSTRING.",
    );
    const { transport: other, came: comes, destroyed } = await greeted();
    const waits = told(other.ask(request));
    comes(i32(64 * 1_048_576));
    expect(destroyed()).toBe(0);
    other.end(CLOSED);
    expect(await waits).toBe("connection: closed");
    const over = await greeted();
    const refused = told(over.transport.ask(request));
    over.came(i32(64 * 1_048_576 + 1));
    expect(await refused).toStartWith("query: One part of the result has 65 MB");
  });

  test("that comes a second time ends the connection", async () => {
    const { transport, came, destroyed } = await greeted();
    const [first, second] = [transport.ask(request), told(transport.ask(request))];
    came(answer(1, 0, Buffer.from("one")));
    expect(await left(first)).toBe("one");
    came(answer(1, 0, Buffer.from("again")));
    expect([await second, destroyed()]).toEqual([UNREADABLE, 1]);
  });
});

describe("the first answer", () => {
  test.each([
    Buffer.from("HTTP/1.1 400 Bad Request\r\n\r\n"),
    Buffer.from("SSH-2.0-OpenSSH_9.6\r\n"),
    i32(0),
    i32(-1),
    i32(65_537),
  ])("of something else is told as such", async (bytes) => {
    const { transport, came } = line();
    const greeting = told(transport.greet(Buffer.from([1])));
    came(bytes);
    expect(await greeting).toBe("connection: The answer is not one of Apache Ignite. Check Host and Port.");
  });

  test("is taken only once it was asked for", () => {
    const { came, destroyed } = line();
    came(framed(WELCOME));
    expect(destroyed()).toBe(1);
  });
});

describe("a request", () => {
  const LONG = Buffer.alloc(1_048_576, "x");

  test("goes out in pieces, the last of them once the others are gone", async () => {
    const { transport, written, waiting } = await greeted(false);
    let sent = false;
    void told(
      transport.ask(
        () => LONG,
        () => (sent = true),
      ),
    );
    let pieces = 0;
    while (waiting.length > 0) {
      pieces += 1;
      expect(sent).toBe(false);
      waiting.shift()!();
    }
    expect([pieces, sent, written.length]).toEqual([15, true, 16]);
    expect(Buffer.concat(written).equals(LONG)).toBe(true);
  });

  test("that is given up on its way is never whole on the other side", async () => {
    const { transport, written, waiting, destroyed } = await greeted(false);
    const asked = told(transport.ask(() => LONG));
    waiting.shift()!();
    transport.end(CLOSED);
    for (const gone of waiting.splice(0)) gone();
    expect(await asked).toBe("connection: closed");
    expect([Buffer.concat(written).length < LONG.length, destroyed()]).toEqual([true, 1]);
  });

  test("of a connection that ended is answered why, and nothing is sent", async () => {
    const { transport, written } = await greeted();
    transport.end(CLOSED);
    transport.end(new IgniteError("connection", "a later reason"));
    expect(await told(transport.ask(request))).toBe("connection: closed");
    expect(await told(transport.greet(Buffer.from([1])))).toBe("connection: closed");
    expect(written).toEqual([]);
  });

  test("is answered once the socket broke or closed, with the runtime's code", async () => {
    const broken = await greeted();
    const asked = broken.transport.ask(request).catch((error: unknown) => error);
    broken.socket.emit("error", Object.assign(new Error("reset"), { code: "ECONNRESET" }));
    expect(await asked).toBeInstanceOf(ConnectionLostError);
    expect(await asked).toMatchObject({ cause: "ECONNRESET" });
    const closed = await greeted();
    const waits = closed.transport.ask(request).catch((error: unknown) => error);
    closed.socket.emit("close");
    expect(await waits).toMatchObject({ cause: undefined });
    closed.came(answer(1, 0, Buffer.from("late")));
  });
});
