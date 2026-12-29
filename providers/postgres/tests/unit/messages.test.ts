/**
 * The messages of a connection handed to `pg` whole, over `pg`'s own connection and parser and a stream the test
 * writes: however the network cuts what a server sends, the driver reads the same messages.
 *
 * tests/integration/rows-as-asked.test.ts holds what a statement does with its large rows, and
 * tests/live/postgres-large-result-live.ts what they take of memory.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { PassThrough } from "node:stream";
import { BATCH_MAX_BYTES } from "@libredb/provider-sdk/calls";
import { Connection } from "pg";
import { ConnectionError } from "../../src/errors";
import { takesLargeRows, wholeMessages } from "../../src/messages";
import { asksFor, columns, done, failure, message, notice, row } from "../helpers/wire-server";

const MIB = 1_048_576;
const READY = message("Z", Buffer.from("I"));

interface Read {
  readonly name: string;
  readonly fields?: readonly unknown[];
}

/** A connection over a stream the test writes, and each message `pg` read from it, a row with its cells. */
function connected() {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const connection = new Connection({ stream } as never);
  wholeMessages(connection);
  const read: Read[] = [];
  connection.on("message", ({ name, fields }: Read) => read.push(name === "dataRow" ? { name, fields } : { name }));
  (connection as unknown as { attachListeners(on: PassThrough): void }).attachListeners(stream);
  return { stream, connection, read };
}

/** What `pg` read of `bytes`, sent in parts of `size` bytes. */
function readIn(size: number, bytes: Buffer): Read[] {
  const { stream, read } = connected();
  for (let at = 0; at < bytes.length; at += size) stream.emit("data", bytes.subarray(at, at + size));
  return read;
}

describe("the messages of a connection", () => {
  test("are the same however the network cuts them", () => {
    // Two characters of three bytes across every cut, and rows on both sides of the size that has its own memory.
    const wide = "ş€".repeat(20_000);
    const answer = Buffer.concat([
      columns(["id", 23], ["body", 25]),
      row("1", null),
      row("2", wide),
      notice("between"),
      row(),
      row("3", ""),
      row("4", wide.slice(1)),
      done("SELECT 5"),
      READY,
    ]);
    const expected: Read[] = [
      { name: "rowDescription" },
      { name: "dataRow", fields: ["1", null] },
      { name: "dataRow", fields: ["2", wide] },
      { name: "notice" },
      { name: "dataRow", fields: [] },
      { name: "dataRow", fields: ["3", ""] },
      { name: "dataRow", fields: ["4", wide.slice(1)] },
      { name: "commandComplete" },
      { name: "readyForQuery" },
    ];

    for (const size of [1, 2, 3, 4, 5, 6, 7, 11, 4_096, 65_536, 65_537, 99_999, answer.length]) {
      expect(readIn(size, answer)).toEqual(expected);
    }
  });

  test.each([
    ["asks for a sign-in the driver does not know", asksFor(13), /^The server asked for a sign-in .*type 13\)/],
    // The driver takes the bytes behind it for the kind, where there are any.
    ["asks for one without saying which", message("R"), /^The server (asked for a sign-in|sent a message) /],
    [
      "sends a row with fewer cells than it says",
      message("D", Buffer.from([0x7f, 0xff])),
      /^The server sent a message /,
    ],
    ...[0, 1, 2, 3].map(
      (length) =>
        [
          `sends a message that states a length of ${length}`,
          Buffer.from([0x53, 0, 0, 0, length]),
          /^The server sent a message .*a length of \d, less than its own four bytes\)/,
        ] as const,
    ),
  ])("a server that %s ends the connection with an error, and nothing after it is read", (_, unreadable, words) => {
    // In one part with what follows, and in parts of the message's own.
    for (const size of [1_000_000, 6]) {
      const { stream, read } = connected();
      const destroyed = spyOn(stream, "destroy");
      const sent = Buffer.concat([notice("before"), unreadable, notice("x".repeat(100)), READY]);

      for (let at = 0; at < sent.length && !stream.destroyed; at += size) {
        stream.emit("data", Buffer.from(sent.subarray(at, at + size)));
      }

      expect(read).toEqual([{ name: "notice" }]);
      const error = destroyed.mock.calls[0]?.[0];
      expect(error).toBeInstanceOf(ConnectionError);
      expect(error?.message).toMatch(words);
    }
  });

  test("a message the driver cannot read is not told as a sign-in where it comes in one part with one", () => {
    const { stream, read } = connected();
    const destroyed = spyOn(stream, "destroy");

    stream.emit("data", Buffer.concat([asksFor(0), message("D", Buffer.from([0x7f, 0xff]))]));

    expect(read).toEqual([{ name: "authenticationOk" }]);
    expect(destroyed.mock.calls[0]?.[0]?.message).toStartWith(
      "The server sent a message that the driver cannot read (",
    );
  });

  test("an error and a notice are read as they are, with and without fields, however the network cuts them", () => {
    const reports = [failure("42P01", "no such table", 7), message("E", Buffer.alloc(1)), notice("x".repeat(70_000))];
    // A field's text may be empty, and a field may be named by any letter.
    const odd = message("N", Buffer.from("S\0?\0MSMS\0\0"));
    const expected = ["error", "error", "notice", "notice", "readyForQuery"].map((name) => ({ name }));

    for (const size of [1, 2, 5, 6, 7, 65_536, 1_000_000]) {
      expect(readIn(size, Buffer.concat([...reports, odd, READY]))).toEqual(expected);
    }
  });

  test("a large error is read at once, with one field and with very many", () => {
    for (const fields of [`M${"x".repeat(1_048_576)}\0`, "M\0".repeat(524_288)]) {
      const sent = Buffer.concat([message("E", Buffer.from(`${fields}\0`)), READY]);
      const started = performance.now();

      expect(readIn(65_536, sent)).toEqual([{ name: "error" }, { name: "readyForQuery" }]);
      expect(performance.now() - started).toBeLessThan(5_000);
    }
  });

  describe("take no memory once the driver has read them", () => {
    /** Parts as a socket hands them on: each in memory of its own. */
    const parts = (bytes: Buffer, size: number) =>
      Array.from({ length: Math.ceil(bytes.length / size) }, (_, part) => {
        const cut = bytes.subarray(part * size, (part + 1) * size);
        const own = Buffer.allocUnsafeSlow(cut.length);
        cut.copy(own);
        return own;
      });

    /** What is still held of the memory that `buffers` have for themselves. */
    const held = (buffers: readonly Buffer[]) =>
      buffers
        .filter(({ length, buffer }) => length === buffer.byteLength)
        .reduce((bytes, { length }) => bytes + length, 0);

    /** What `pg` read of `sent`, and each buffer the connection made for itself on the way. */
    function readOf(sent: readonly Buffer[]) {
      const { stream, read } = connected();
      const made = [spyOn(Buffer, "allocUnsafeSlow"), spyOn(Buffer, "concat"), spyOn(Buffer, "from")];
      try {
        for (const part of sent) stream.emit("data", part);
        return { read, own: made.flatMap(({ mock }) => mock.results.map(({ value }) => value as Buffer)) };
      } finally {
        for (const spied of made) spied.mockRestore();
      }
    }

    test.each([
      ["small rows", 2_000, 100],
      // The first part ends three bytes into a row, before its size.
      ["rows whose size is cut in two", 200, 912],
      ["rows of a third of a part", 20, 20_000],
      ["rows of several parts", 3, 200_000],
    ])("%s", (_, count, bytes) => {
      const texts = Array.from({ length: count }, (__, id) => `${id}`.padEnd(bytes, "x"));
      const sent = parts(Buffer.concat(texts.map((text) => row(text))), 65_536);

      const { read, own } = readOf(sent);

      expect(read.map(({ fields }) => fields?.[0])).toEqual(texts);
      expect(own.length).toBeGreaterThan(0);
      expect([held(sent), held(own)]).toEqual([0, 0]);
    });

    test.each([
      ["a large notice", notice("x".repeat(200_000)), [{ name: "notice" }]],
      ["what a COPY sends, which is passed over", message("d", Buffer.alloc(200_000)), []],
    ])("%s", (_, bytes, expected) => {
      const sent = parts(bytes, 65_536);
      const { read, own } = readOf(sent);
      expect(read).toEqual(expected);
      expect([held(sent), held(own)]).toEqual([0, 0]);
    });

    test("a row that waits keeps the part of it that came, and no more", () => {
      const next = row("x".repeat(BATCH_MAX_BYTES));
      const sent = parts(Buffer.concat([row("y".repeat(60_000)), next.subarray(0, 1_000)]), 65_536);
      const { stream, read } = connected();
      stream.emit("data", sent[0]);
      expect(held(sent)).toBe(0);
      stream.emit("data", next.subarray(1_000));
      expect(read.map(({ fields }) => String(fields?.[0]).length)).toEqual([60_000, BATCH_MAX_BYTES]);
    });

    test("a part that shares its memory with others keeps it", () => {
      const both = Buffer.concat([row("1"), row("2")]);
      const { stream, read } = connected();
      stream.emit("data", both.subarray(0, row("1").length));
      stream.emit("data", both.subarray(row("1").length));
      expect(read.map(({ fields }) => fields?.[0])).toEqual(["1", "2"]);
    });

    // `pg` computes the answer to it later, from the salt where it stands in the message.
    test.each([1, 4, 9, 12, 13])(
      "but for the salt a login is asked the password with, in parts of %i bytes",
      (size) => {
        const asked = message("R", Buffer.from([0, 0, 0, 5]), Buffer.from("salt"));
        const { stream, connection } = connected();
        let salt: Buffer | undefined;
        connection.on("authenticationMD5Password", (request: { readonly salt: Buffer }) => (salt = request.salt));
        for (const part of parts(asked, size)) stream.emit("data", part);
        expect(salt?.toString()).toBe("salt");
      },
    );
  });
});

describe("a statement that takes large rows", () => {
  /** A connection whose statement passes over the rows `unseen` names by their place among the large ones. */
  function taking(unseen: readonly number[]) {
    const { stream, connection, read } = connected();
    const told: string[] = [];
    let asked = 0;
    const taker = {
      passesOver() {
        told.push("asked");
        return unseen.includes(asked++);
      },
      announce: (bytes: number) => void told.push(`announced ${bytes}`),
      refuse: () => void told.push("refused"),
    };
    takesLargeRows(connection, taker);
    const ids = () => read.filter(({ name }) => name === "dataRow").map(({ fields }) => fields?.[0]);
    return { stream, read, told, ids };
  }
  const large = (id: string, bytes = BATCH_MAX_BYTES) => row(id, "x".repeat(bytes));

  test("is told of each once its size is here, and again before it is read, and of no smaller one", () => {
    const { stream, told, ids } = taking([]);
    const bytes = large("1");
    stream.emit("data", Buffer.concat([row("0", "x".repeat(BATCH_MAX_BYTES - 100)), bytes.subarray(0, 4)]));
    expect(told).toEqual([]);
    stream.emit("data", bytes.subarray(4, 5));
    expect(told).toEqual(["asked", `announced ${bytes.length}`]);
    stream.emit("data", bytes.subarray(5, 6));
    stream.emit("data", bytes.subarray(6, 70_000));
    stream.emit("data", bytes.subarray(70_000));
    expect(told).toEqual(["asked", `announced ${bytes.length}`, "asked"]);
    expect(ids()).toEqual(["0", "1"]);
  });

  test("one that came whole at once is read as any other", () => {
    const { stream, told, ids } = taking([0]);
    stream.emit("data", Buffer.concat([large("1"), row("2", "small")]));
    expect(told).toEqual([]);
    expect(ids()).toEqual(["1", "2"]);
  });

  test("passes over one it does not want, as it is said or later, and what follows is read", () => {
    const { stream, told, ids } = taking([0, 2]);
    const [first, second] = [large("1"), large("2")];
    stream.emit("data", Buffer.concat([row("0", "a"), first.subarray(0, 100)]));
    stream.emit("data", first.subarray(100, 500_000));
    // The end of the one passed over, a row, and the start of the next large one.
    stream.emit("data", Buffer.concat([first.subarray(500_000), row("1b", "b"), second.subarray(0, 50)]));
    expect(told).toEqual(["asked", "asked", `announced ${second.length}`]);
    stream.emit("data", Buffer.concat([second.subarray(50), row("3", "c")]));
    expect(told).toHaveLength(4);
    expect(ids()).toEqual(["0", "1b", "3"]);
  });

  test("is not asked about the rows of the statement after it, wherever its last message was cut", () => {
    for (let at = 0; at <= READY.length; at += 1) {
      const { stream, told, ids } = taking([0]);
      stream.emit("data", Buffer.concat([done("SELECT 0"), READY.subarray(0, at)]));
      stream.emit("data", READY.subarray(at));
      const bytes = large("1");
      stream.emit("data", bytes.subarray(0, 100));
      stream.emit("data", bytes.subarray(100));
      expect([at, told, ids()]).toEqual([at, [], ["1"]]);
    }
  });

  test("reads one of 64 MiB, is refused one a byte larger before its content is taken, and reads the row after it", () => {
    // Its type, its size, how many cells it has and the size of each, and the first cell.
    const around = 1 + 4 + 2 + 4 + 1 + 4;
    const largest = large("1", 64 * MIB - around);
    const { stream, told, ids } = taking([]);
    stream.emit("data", largest.subarray(0, 100));
    stream.emit("data", largest.subarray(100));
    expect(told).toEqual(["asked", `announced ${64 * MIB}`, "asked"]);

    told.length = 0;
    const tooLarge = large("2", 64 * MIB - around + 1);
    stream.emit("data", tooLarge.subarray(0, 100));
    stream.emit("data", tooLarge.subarray(100, 101));
    expect(told).toEqual(["asked", `announced ${64 * MIB + 1}`, "asked", "refused"]);
    stream.emit("data", tooLarge.subarray(101));
    stream.emit("data", row("3", "c"));
    expect(ids()).toEqual(["1", "3"]);
  });

  test("is not told of a large message that is no row", () => {
    const { stream, read, told } = taking([0]);
    const words = notice("x".repeat(BATCH_MAX_BYTES));
    stream.emit("data", words.subarray(0, 100));
    stream.emit("data", words.subarray(100));
    expect(told).toEqual([]);
    expect(read).toEqual([{ name: "notice" }]);
  });
});

test("what a COPY sends is passed over where it did not come at once, whatever its size, and what follows is read", () => {
  const { stream, read } = connected();
  const small = message("d", Buffer.from("7\n"));
  const copied = message("d", Buffer.alloc(65 * MIB));
  stream.emit("data", Buffer.concat([small, copied.subarray(0, 3)]));
  stream.emit("data", copied.subarray(3, 4));
  stream.emit("data", copied.subarray(4, 70_000));
  stream.emit("data", Buffer.concat([copied.subarray(70_000), message("c"), row("1")]));
  expect(read).toEqual([{ name: "copyData" }, { name: "copyDone" }, { name: "dataRow", fields: ["1"] }]);
});

describe("a message larger than any is read", () => {
  // A row of no caller's statement, and what an HTTP server says begins with.
  test.each(["D", "H"])("of the type %s ends the connection, and says so", async (type) => {
    const { stream } = connected();
    const failed = new Promise<Error>((resolve) => stream.once("error", resolve));
    const header = Buffer.from(`${type}\0\0\0\0`);
    header.writeUInt32BE(65 * MIB, 1);
    stream.emit("data", header);
    stream.emit("data", Buffer.alloc(10));
    expect((await failed).message).toBe(
      "The server sent a message larger than 64 MiB, which is not read here, so its connection was closed.",
    );
  });
});
