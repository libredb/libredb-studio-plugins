/**
 * The messages of a connection handed to `pg` whole, over `pg`'s own connection and parser and a stream the test
 * writes: however the network cuts what a server sends, the driver reads the same messages.
 *
 * tests/integration/rows-as-asked.test.ts holds what a statement does with its large rows, and
 * tests/live/postgres-large-result-live.ts what they take of memory.
 */
import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { BATCH_MAX_BYTES } from "@libredb/provider-sdk/calls";
import { Connection } from "pg";
import { takesLargeRows, wholeMessages } from "../../src/messages";
import { columns, done, message, notice, row } from "../helpers/wire-server";

const MIB = 1_048_576;
const READY = message("Z", Buffer.from("I"));

interface Read {
  readonly name: string;
  readonly fields?: readonly unknown[];
}

/** A connection over a stream the test writes, and each message `pg` read from it, a row with its cells. */
function connected() {
  const stream = new PassThrough();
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
    ["row", row],
    ["notice", notice],
  ])("a large %s's memory is given back once the driver has read it", (_, made) => {
    const text = "x".repeat(100_000);
    const { stream, connection } = connected();
    const memory: Buffer[] = [];
    const { allocUnsafeSlow } = Buffer;
    Buffer.allocUnsafeSlow = (size) => {
      const own = allocUnsafeSlow(size);
      memory.push(own);
      return own;
    };
    const read: unknown[] = [];
    connection.on("dataRow", ({ fields }: Read) => read.push(...(fields ?? [])));
    connection.on("notice", (raised: { readonly message?: string }) => read.push(raised.message));
    try {
      const bytes = made(text);
      stream.emit("data", bytes.subarray(0, 50_000));
      stream.emit("data", bytes.subarray(50_000));
    } finally {
      Buffer.allocUnsafeSlow = allocUnsafeSlow;
    }

    expect(memory.map(({ buffer }) => buffer.byteLength)).toEqual([0]);
    expect(read).toEqual([text]);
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
