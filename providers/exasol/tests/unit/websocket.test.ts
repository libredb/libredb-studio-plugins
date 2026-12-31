/** The client side of a WebSocket, over a socket the test holds: what it sends, reads, refuses and bounds. */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { openWebSocket, type WebSocketBounds } from "../../src/websocket";
import { serverFrame as frame } from "../helpers/fake-exasol";

const BOUNDS: WebSocketBounds = { headBytes: 1_024, headTimeoutMs: 60_000, messageBytes: 100_000 };

const serverFrame = (first: number, body: Buffer | string): Buffer => frame(body, first);

class FakeSocket extends EventEmitter {
  readonly written: Buffer[] = [];
  paused = false;
  destroyed = false;
  /** What a write answers: false while the socket holds more than it wants to. */
  takes = true;
  write(data: Uint8Array): boolean {
    this.written.push(Buffer.from(data));
    return this.takes;
  }
  pause(): void {
    this.paused = true;
  }
  resume(): void {
    this.paused = false;
  }
  destroy(): void {
    this.destroyed = true;
  }
  say(...bytes: readonly (Buffer | string)[]): void {
    this.emit("data", Buffer.concat(bytes.map((each) => Buffer.from(each as string))));
  }
}

const failure = (word: string) => () => new Error(word);
const ended: { end(reason: Error): void }[] = [];
afterEach(() => {
  for (const connection of ended.splice(0)) connection.end(new Error("the test is over"));
});

function start(bounds: Partial<WebSocketBounds> = {}) {
  const socket = new FakeSocket();
  const connection = openWebSocket(socket, {
    request: { host: "db.example:8563", path: "/", userAgent: "Tests" },
    bounds: { ...BOUNDS, ...bounds },
    failures: {
      refused: (status) => new Error(`refused ${status}`),
      silent: failure("silent"),
      unreadable: failure("unreadable"),
      tooLarge: (bytes) => new Error(`${bytes} is too large`),
      lost: failure("lost"),
    },
  });
  ended.push(connection);
  const key = /^Sec-WebSocket-Key: (\S+)$/m.exec(String(socket.written[0]).replaceAll("\r", ""))?.[1];
  const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  return {
    socket,
    connection,
    accept,
    taken: `HTTP/1.1 101 Switching Protocols\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  };
}

async function opened(bounds: Partial<WebSocketBounds> = {}) {
  const all = start(bounds);
  all.socket.say(all.taken);
  await all.connection.ready;
  all.socket.written.length = 0;
  return all;
}

/** A frame of a client, read back: its opcode and its body without the mask. */
function sent(frame: Buffer): { opcode: number; masked: boolean; body: string; length: number } {
  const short = frame[1]! & 0x7f;
  const at = short < 126 ? 2 : short === 126 ? 4 : 10;
  const body = frame.subarray(at + 4).map((byte, index) => byte ^ frame[at + (index & 3)]!);
  return { opcode: frame[0]!, masked: frame[1]! >= 0x80, body: Buffer.from(body).toString(), length: at };
}

describe("the upgrade", () => {
  test("asks once, by the RFC, and with nothing of the user in it", () => {
    const { socket } = start();
    expect(socket.written).toHaveLength(1);
    expect(String(socket.written[0])).toMatch(
      /^GET \/ HTTP\/1\.1\r\nHost: db\.example:8563\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: [A-Za-z0-9+/]{22}==\r\nSec-WebSocket-Version: 13\r\nUser-Agent: Tests\r\n\r\n$/,
    );
  });

  test("is taken from an answer in any pieces, with a message right behind it", async () => {
    const { socket, connection, taken } = start();
    for (const byte of Buffer.concat([Buffer.from(taken), serverFrame(0x81, "hello")])) socket.say(Buffer.of(byte));
    await connection.ready;
    expect(await connection.next()).toEqual(Buffer.from("hello"));
  });

  test.each([
    ["another accept value", () => "HTTP/1.1 101 X\r\nSec-WebSocket-Accept: AAAA\r\n\r\n", "refused undefined"],
    ["no accept value", () => "HTTP/1.1 101 X\r\n\r\n", "refused undefined"],
    [
      "two accept values",
      (accept: string) => `HTTP/1.1 101 X\r\n${`Sec-WebSocket-Accept: ${accept}\r\n`.repeat(2)}\r\n`,
      "refused undefined",
    ],
    [
      "an accept value and one with a space in it",
      (accept: string) => `HTTP/1.1 101 X\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Accept: a b\r\n\r\n`,
      "refused undefined",
    ],
    ["a page", () => "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n", "refused 200"],
    ["a redirect", () => "HTTP/1.1 302 Found\r\nLocation: http://other/\r\n\r\n", "refused 302"],
    ["another protocol", () => "SSH-2.0-OpenSSH\r\n\r\n", "refused undefined"],
    ["an endless head", () => "x".repeat(1_024), "refused undefined"],
  ])("ends with %s", async (_, answer, told) => {
    const { socket, connection, accept } = start();
    socket.say(answer(accept));
    await expect(connection.ready).rejects.toThrow(told);
    expect(socket.destroyed).toBe(true);
    await expect(connection.next()).rejects.toThrow(told);
  });

  test("has a time of its own", async () => {
    const { socket, connection } = start({ headTimeoutMs: 10 });
    await expect(connection.ready).rejects.toThrow("silent");
    await Bun.sleep(30);
    expect(socket.destroyed).toBe(true);
  });

  test("ends with the socket", async () => {
    const { socket, connection } = start();
    socket.emit("close");
    await expect(connection.ready).rejects.toThrow("lost");
  });
});

describe("messages out", () => {
  test.each([0, 5, 125, 126, 65_535, 65_536])("a body of %i bytes is one masked frame", async (length) => {
    const { socket, connection } = await opened();
    connection.text("a".repeat(length));
    const [text] = socket.written.map(sent);
    expect(text).toMatchObject({ opcode: 0x81, masked: true, body: "a".repeat(length) });
    expect(text!.length).toBe(length < 126 ? 2 : length < 65_536 ? 4 : 10);
  });

  test("none leaves once the connection ended", async () => {
    const { socket, connection } = await opened();
    connection.end(new Error("over"));
    expect(() => connection.text("a")).toThrow("over");
    expect(socket.written).toEqual([]);
  });
});

describe("messages in", () => {
  const LARGE = Buffer.alloc(70_000, "7");

  test("come whole from any pieces and any frames, one for each call", async () => {
    const stream = Buffer.concat([
      serverFrame(0x81, "é"),
      serverFrame(0x01, "a"),
      serverFrame(0x89, "p"),
      serverFrame(0x00, ""),
      serverFrame(0x80, "b"),
      serverFrame(0x8a, "unasked"),
      serverFrame(0x81, LARGE),
      serverFrame(0x81, Buffer.from([0xef, 0xbb, 0xbf, 0x61])),
    ]);
    for (const size of [1, 3, 1_000, stream.length]) {
      const { socket, connection } = await opened();
      for (let at = 0; at < stream.length; at += size) socket.say(stream.subarray(at, at + size));
      expect(await connection.next()).toEqual(Buffer.from("é"));
      expect(await connection.next()).toEqual(Buffer.from("ab"));
      expect(await connection.next()).toEqual(LARGE);
      // A byte order mark is a character of the text.
      expect(await connection.next()).toEqual(Buffer.from("\ufeffa"));
      expect(socket.written.map(sent)).toMatchObject([{ opcode: 0x8a, body: "p" }]);
    }
  });

  test("the socket is paused while one waits that nobody asked for", async () => {
    const { socket, connection } = await opened();
    socket.say(serverFrame(0x81, "a"), serverFrame(0x81, "b"));
    expect(socket.paused).toBe(true);
    await connection.next();
    expect(socket.paused).toBe(false);
    expect(await connection.next()).toEqual(Buffer.from("b"));
  });

  test("a ping is passed over while the socket takes no more", async () => {
    const { socket } = await opened();
    socket.takes = false;
    socket.say(serverFrame(0x89, "1"), serverFrame(0x89, "2"));
    expect(socket.written).toHaveLength(1);
    socket.takes = true;
    socket.emit("drain");
    socket.say(serverFrame(0x89, "3"));
    expect(socket.written.map(sent).map(({ body }) => body)).toEqual(["1", "3"]);
  });

  const text = serverFrame(0x81, "whole");
  test.each<readonly [string, Buffer, string]>([
    ["a frame with a reserved bit", Buffer.of(0xc1, 0), "unreadable"],
    ["a masked frame", Buffer.of(0x81, 0x80, 0, 0, 0, 0), "unreadable"],
    ["an opcode the RFC keeps", Buffer.of(0x83, 0), "unreadable"],
    ["a control frame in parts", Buffer.of(0x09, 0), "unreadable"],
    ["a control frame that is too long", Buffer.of(0x89, 126, 0, 126), "unreadable"],
    ["a part that follows nothing", serverFrame(0x80, "a"), "unreadable"],
    ["a message inside another", Buffer.concat([serverFrame(0x01, "a"), serverFrame(0x81, "b")]), "unreadable"],
    ["a text that is not UTF-8", serverFrame(0x81, Buffer.of(0xff)), "unreadable"],
    ["bytes", serverFrame(0x82, "a"), "unreadable"],
    ["a message over its bound", serverFrame(0x81, "a".repeat(100_001)).subarray(0, 10), "100001 is too large"],
    ["a length past every number", Buffer.concat([Buffer.of(0x81, 127), Buffer.alloc(8, 0xff)]), "is too large"],
    [
      "parts that together are over the bound",
      Buffer.concat([serverFrame(0x01, "a".repeat(60_000)), serverFrame(0x80, "a".repeat(40_001)).subarray(0, 4)]),
      "100001 is too large",
    ],
    ["a close", Buffer.of(0x88, 0), "lost"],
  ])("%s ends the connection: alone, in pieces and with what follows", async (_, bytes, told) => {
    for (const pieces of [[bytes], [...bytes].map((byte) => Buffer.of(byte)), [Buffer.concat([bytes, text, text])]]) {
      const { socket, connection } = await opened();
      const next = connection.next();
      next.catch(() => {});
      for (const piece of pieces) socket.say(piece);
      await expect(next).rejects.toThrow(told);
      await expect(connection.next()).rejects.toThrow(told);
      expect(socket.destroyed).toBe(true);
    }
  });

  test("the bound is the one stated last", async () => {
    const { socket, connection } = await opened();
    connection.takeUpTo(200_000);
    socket.say(serverFrame(0x81, "a".repeat(200_000)));
    expect(await connection.next()).toHaveLength(200_000);
    socket.say(serverFrame(0x81, "a".repeat(200_001)).subarray(0, 10));
    await expect(connection.next()).rejects.toThrow("200001 is too large");
  });

  test("a message that came before the socket closed is answered, and the next is not", async () => {
    const { socket, connection } = await opened();
    const first = connection.next();
    socket.say(text);
    expect(await first).toEqual(Buffer.from("whole"));
    const second = connection.next();
    socket.emit("error", new Error("ECONNRESET"));
    socket.emit("close");
    await expect(second).rejects.toThrow("lost");
  });

  test("the first reason of an end stays the one", async () => {
    const { socket, connection } = await opened();
    connection.end(new Error("first"));
    connection.end(new Error("second"));
    socket.say(text);
    socket.emit("error", new Error("late"));
    await expect(connection.next()).rejects.toThrow("first");
  });
});
