/**
 * Frames over a socket: an answer is what comes whole behind its length and nothing beside it, and a request counts as
 * sent from the moment its last piece is handed over, not before.
 */
import { describe, expect, test } from "bun:test";
import { openTransport } from "../../src/transport";
import { FakeSocket } from "../helpers/socket";
import { framed } from "../helpers/wire";

const MOST = 1_000;

function opened() {
  const socket = new FakeSocket();
  /** The failures made of what came. */
  const told: string[] = [];
  const made = (message: string) => (): Error => {
    told.push(message);
    return new Error(message);
  };
  const transport = openTransport(socket, {
    maxFrameBytes: MOST,
    failures: {
      foreign: made("foreign"),
      tooLarge: made("too large"),
      unreadable: made("unreadable"),
      lost: (code, answered) => new Error(`lost ${code} ${answered}`),
    },
  });
  return { socket, transport, told };
}

const failure = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "answered",
    (error: Error) => error.message,
  );
const body = (text: string): Buffer => Buffer.from(text);

describe("an answer", () => {
  test("comes back whole from pieces of any size", async () => {
    const { socket, transport } = opened();
    for (const size of [1, 3, 100]) {
      const answer = transport.request(body("ask"));
      const frame = framed(body("the answer"));
      for (let at = 0; at < frame.length; at += size) socket.emit("data", frame.subarray(at, at + size));
      expect(String(await answer)).toBe("the answer");
    }
    expect(socket.written.map(String)).toEqual(Array(3).fill("\0\0\0\u0003ask"));
    expect(socket.isDestroyed).toBe(false);
  });

  test("with anything behind it ends the connection, and so does one nobody asked for", async () => {
    const { socket, transport } = opened();
    const answer = failure(transport.request(body("ask")));
    socket.emit("data", Buffer.concat([framed(body("a")), framed(body("b"))]));
    expect(await answer).toBe("unreadable");
    expect(socket.isDestroyed).toBe(true);
    const other = opened();
    void other.transport.request(body("ask"));
    other.socket.answer(body("a"));
    other.socket.answer(body("b"));
    expect(await failure(other.transport.request(body("ask")))).toBe("unreadable");
  });

  test("whose length is no answer's is the word of another service at first, and too large later", async () => {
    for (const first of [Buffer.from("HTTP/1.1 400 Bad Request\r\n\r\n"), Buffer.from([0xff, 0xff, 0xff, 0xff])]) {
      const { socket, transport } = opened();
      const answer = failure(transport.request(body("ask")));
      socket.emit("data", first);
      expect(await answer).toBe("foreign");
    }
    for (const [length, told] of [
      [MOST + 1, "too large"],
      [-1, "unreadable"],
    ] as const) {
      const { socket, transport } = opened();
      const first = transport.request(body("ask"));
      socket.answer(body("a"));
      await first;
      const answer = failure(transport.request(body("ask")));
      const stated = Buffer.alloc(4);
      stated.writeInt32BE(length);
      socket.emit("data", stated);
      expect(await answer).toBe(told);
    }
  });
});

describe("a request", () => {
  test("is sent as its last piece is handed over, and each piece waits for the one before", async () => {
    const { socket, transport } = opened();
    socket.isSlow = true;
    let sent = 0;
    const answer = transport.request(Buffer.alloc(150_000, "x"), () => {
      sent += 1;
    });
    const handedOver = (): number => socket.written.reduce((sum, { length }) => sum + length, 0);
    expect([handedOver(), sent]).toEqual([65_536, 0]);
    socket.take();
    expect([handedOver(), sent]).toEqual([131_072, 0]);
    socket.take();
    expect([handedOver(), sent]).toEqual([150_004, 1]);
    socket.answer(body("done"));
    expect(String(await answer)).toBe("done");
  });

  test("that is stopped between two pieces sends no more", async () => {
    const { socket, transport } = opened();
    socket.isSlow = true;
    let sent = false;
    const answer = failure(
      transport.request(Buffer.alloc(150_000, "x"), () => {
        sent = true;
      }),
    );
    transport.end(new Error("stopped"));
    socket.take();
    expect(await answer).toBe("stopped");
    expect({ pieces: socket.written.length, sent, destroyed: socket.isDestroyed }).toEqual({
      pieces: 1,
      sent: false,
      destroyed: true,
    });
  });
});

describe("the end", () => {
  test("of a socket that could not take a piece comes before the next piece, and the request is not sent", async () => {
    const { socket, transport } = opened();
    socket.isSlow = true;
    let sent = false;
    const answer = failure(
      transport.request(Buffer.alloc(100_000, "x"), () => {
        sent = true;
      }),
    );
    const reset = Object.assign(new Error("reset"), { code: "ECONNRESET" });
    // The write is told of the failure first, and the socket of it after that.
    socket.take(reset);
    expect({ pieces: socket.written.length, sent }).toEqual({ pieces: 1, sent: false });
    socket.emit("error", reset);
    expect(await answer).toBe("lost ECONNRESET false");
  });

  test("leaves what comes behind it unread", async () => {
    const { socket, transport, told } = opened();
    transport.endAfter([body("bye")], new Error("over"), 20);
    socket.answer(body("late"));
    socket.answer(body("later"));
    expect(told).toEqual([]);
    expect(await failure(transport.request(body("ask")))).toBe("over");
    socket.emit("close");
  });

  test("of the connection by itself is told with its code and whether anything had been answered", async () => {
    const { socket, transport } = opened();
    const first = failure(transport.request(body("ask")));
    socket.emit("error", Object.assign(new Error("reset"), { code: "ECONNRESET" }));
    socket.emit("close");
    expect(await first).toBe("lost ECONNRESET false");
    expect(await failure(transport.request(body("ask")))).toBe("lost ECONNRESET false");
    const other = opened();
    const answered = other.transport.request(body("ask"));
    other.socket.answer(body("a"));
    await answered;
    other.socket.emit("close");
    expect(await failure(other.transport.request(body("ask")))).toBe("lost undefined true");
  });

  test("behind last words writes them, and destroys a socket the other side leaves open", async () => {
    const { socket, transport } = opened();
    transport.endAfter([body("bye"), body("now")], new Error("over"), 20);
    expect(socket.written.map(String)).toEqual(["\0\0\0\u0003bye\0\0\0\u0003now"]);
    expect({ ended: socket.isEnded, destroyed: socket.isDestroyed }).toEqual({ ended: true, destroyed: false });
    expect(await failure(transport.request(body("ask")))).toBe("over");
    await Bun.sleep(40);
    expect(socket.isDestroyed).toBe(true);
    const other = opened();
    other.transport.endAfter([], new Error("over"), 20);
    other.socket.emit("close");
    await Bun.sleep(40);
    expect(other.socket.isDestroyed).toBe(false);
  });
});
