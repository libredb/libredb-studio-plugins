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

  test("a large row's memory is given back once the driver has read it", () => {
    const { stream, connection } = connected();
    const memory: Buffer[] = [];
    const { allocUnsafeSlow } = Buffer;
    Buffer.allocUnsafeSlow = (size) => {
      const own = allocUnsafeSlow(size);
      memory.push(own);
      return own;
    };
    let value: unknown;
    connection.on("dataRow", ({ fields }: Read) => ([value] = fields ?? []));
    try {
      const bytes = row("x".repeat(100_000));
      stream.emit("data", bytes.subarray(0, 50_000));
      stream.emit("data", bytes.subarray(50_000));
    } finally {
      Buffer.allocUnsafeSlow = allocUnsafeSlow;
    }

    expect(memory.map(({ buffer }) => buffer.byteLength)).toEqual([0]);
    expect(value).toBe("x".repeat(100_000));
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
    return { stream, told, ids };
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

  test("is refused one larger than 64 MiB before its content is taken, and reads the row after it", () => {
    const { stream, told, ids } = taking([]);
    const header = Buffer.alloc(5, "D");
    header.writeUInt32BE(65 * MIB - 1, 1);
    stream.emit("data", Buffer.concat([row("0", "a"), header]));
    expect(told).toEqual(["asked", `announced ${65 * MIB}`]);
    for (let part = 0; part < 65; part += 1) stream.emit("data", Buffer.alloc(part === 0 ? MIB - 5 : MIB));
    stream.emit("data", row("2", "c"));
    expect(told).toEqual(["asked", `announced ${65 * MIB}`, "asked", "refused"]);
    expect(ids()).toEqual(["0", "2"]);
  });

  test("is not told of a large message that is no row", () => {
    const { stream, told } = taking([0]);
    const copied = message("d", Buffer.alloc(BATCH_MAX_BYTES));
    stream.emit("data", copied.subarray(0, 100));
    stream.emit("data", copied.subarray(100));
    expect(told).toEqual([]);
  });
});

describe("a message larger than any is read", () => {
  test.each([
    ["D", "One row of this result is larger than 64 MiB"],
    // What an HTTP server says begins with it.
    ["H", "The server sent a message larger than 64 MiB, which is not read"],
  ])("of the type %s ends the connection, and says what it was", async (type, said) => {
    const { stream } = connected();
    const failed = new Promise<Error>((resolve) => stream.once("error", resolve));
    const header = Buffer.from(`${type}\0\0\0\0`);
    header.writeUInt32BE(65 * MIB, 1);
    stream.emit("data", header);
    stream.emit("data", Buffer.alloc(10));
    expect((await failed).message).toStartWith(said);
  });
});
