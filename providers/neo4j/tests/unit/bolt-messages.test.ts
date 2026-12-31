/**
 * The package's reader of a connection's messages, beside the driver's own `Dechunker` over the same bytes, and what it
 * does that the driver's does not: it waits, it passes records over, it bounds a message, and it closes a connection
 * that read a lot.
 */
import { describe, expect, test } from "bun:test";
import { BATCH_MAX_BYTES, CONNECTION_REUSE_MAX_BYTES } from "@libredb/provider-sdk/calls";
import {
  BoltConnections,
  BoltMessages,
  type BoltStatement,
  LARGE_FROM_VALUES,
  MESSAGE_MAX_BYTES,
  SCANNED_FROM_BYTES,
} from "../../src/bolt-messages";
import { GraphClientError } from "../../src/client";
import {
  bytesOf,
  channelBuffer,
  driverDechunker,
  framed,
  pack,
  FAILURE,
  Raw,
  record,
  Struct,
  SUCCESS,
} from "../helpers/packstream";

const silent = () => undefined;
/** The run each connection serves here, but where a test says otherwise. */
const RUN: BoltStatement = { wanted: undefined, announce: silent };

/**
 * A reader over a channel that records what is asked of it, serving `RUN`; `on` runs within each message's delivery.
 */
function reading(on: (reader: BoltMessages, message: Buffer) => void = () => undefined) {
  const asked: string[] = [];
  const errors: unknown[] = [];
  const messages: Buffer[] = [];
  const reader = new BoltMessages(
    {
      _conn: { pause: () => asked.push("pause"), resume: () => asked.push("resume") },
      onerror: (error) => errors.push(error),
      startReceiveTimeout: () => asked.push("start"),
      stopReceiveTimeout: () => asked.push("stop"),
      close: async () => void asked.push("close"),
    },
    (from, message) => {
      messages.push(Buffer.from(message));
      on(from, message);
    },
  );
  reader.serve(RUN);
  const write = (bytes: Buffer) => reader.write(channelBuffer(bytes));
  return { reader, write, messages, asked, errors };
}

const success = (metadata: object) => pack(new Struct(SUCCESS, [metadata]));
const MORE = success({ has_more: true });
const END = success({ type: "r", t_last: 1 });
const large = (bytes: number) => record([new Raw(pack("x".repeat(bytes)))]);

describe("the framing", () => {
  const MESSAGES = [record([1, "two"]), END, record([]), Buffer.of(0xb1), record(["x".repeat(300)]), MORE];
  const stream = Buffer.concat([
    ...MESSAGES.map((message) => framed(message, 7)),
    // A sign of life between two messages, and a message of one chunk.
    Buffer.of(0, 0),
    framed(record([null])),
  ]);
  const all = [...MESSAGES, record([null])];

  test("cut at every byte it answers every message, as the driver's reader does", () => {
    for (let at = 0; at <= stream.length; at++) {
      const { write, messages } = reading();
      const theirs: Buffer[] = [];
      const driver = driverDechunker();
      driver.onmessage = (message) => theirs.push(bytesOf(message));
      for (const part of [stream.subarray(0, at), stream.subarray(at)]) {
        if (part.length === 0) continue;
        write(part);
        driver.write(channelBuffer(part));
      }
      expect(messages).toEqual(all);
      expect(theirs).toEqual(all);
    }
  });

  test("byte by byte too", () => {
    const { write, messages, asked } = reading();
    for (const byte of stream) write(Buffer.of(byte));
    expect(messages).toEqual(all);
    expect(asked).toEqual([]);
  });

  test("a record up to the scan's size is handed on byte for byte, a larger one as its scan answers it", () => {
    const { write, messages } = reading();
    const small = large(SCANNED_FROM_BYTES - 10);
    const scanned = large(SCANNED_FROM_BYTES + 10);
    write(Buffer.concat([framed(small), framed(scanned), framed(large(2_000_000))]));
    expect(messages[0].equals(small)).toBe(true);
    expect(messages[1].equals(scanned)).toBe(true);
    expect(messages[2].length).toBeLessThan(40);
  });
});

describe("holding", () => {
  const three = Buffer.concat([1, 2, 3].map((cell) => framed(record([cell]))));

  test("held within a message it hands no further one on, and goes on where it stopped", () => {
    const { reader, write, messages, asked } = reading((from) => from.hold(RUN));
    write(three);
    expect(messages).toEqual([record([1])]);
    expect(asked).toEqual(["pause", "stop"]);
    reader.goOn(RUN);
    // Held again by the second, so the socket stays as it is.
    expect(messages).toEqual([record([1]), record([2])]);
    expect(asked).toEqual(["pause", "stop", "start", "pause", "stop"]);
    write(framed(record([4])));
    expect(messages).toHaveLength(2);
    reader.goOn(RUN);
    reader.goOn(RUN);
    expect(messages).toEqual([1, 2, 3, 4].map((cell) => record([cell])));
  });

  test("a hold that is undone within its message goes on without a second reader in the first", () => {
    const depths: number[] = [];
    let depth = 0;
    const { write, messages, asked } = reading((from) => {
      depths.push(++depth);
      from.hold(RUN);
      from.goOn(RUN);
      depth--;
    });
    write(three);
    expect(messages).toHaveLength(3);
    expect(depths).toEqual([1, 1, 1]);
    expect(asked.at(-1)).toBe("resume");
  });
});

describe("a large record", () => {
  /** What one socket read brings at the most. */
  const READ = 65_536;

  /** A reader serving a run that is told of its large records and holds the connection within it, if `holds`. */
  function announcing(holds = true) {
    const { reader, write, messages, asked } = reading();
    let written = 0;
    /** What had been written each time the run was told. */
    const told: number[] = [];
    const run: BoltStatement = {
      wanted: undefined,
      announce: () => {
        told.push(written);
        if (holds) reader.hold(run);
      },
    };
    reader.serve(run);
    const bring = (message: Buffer) => {
      const bytes = framed(message);
      written = 0;
      for (let at = 0; at < bytes.length; at += READ) {
        written = Math.min(bytes.length, at + READ);
        write(bytes.subarray(at, written));
      }
    };
    return { reader, run, bring, messages, asked, told };
  }
  const wide = record(Array.from({ length: 4 }, () => new Raw(pack("x".repeat(900_000)))));

  test("is told once 1 MiB of it is known to come, and the rest is read once the connection goes on", () => {
    const { reader, run, bring, messages, asked, told } = announcing();
    for (const count of [1, 2]) {
      bring(wide);
      expect(told).toHaveLength(count);
      // The read that brings the size of the second text, behind the first of 900,000 bytes.
      expect(told.at(-1)).toBe(14 * READ);
      expect(messages).toHaveLength(count - 1);
      expect(asked.slice(-2)).toEqual(["pause", "stop"]);
      reader.goOn(run);
      expect(messages).toHaveLength(count);
      expect(messages.at(-1)!.equals(wide)).toBe(true);
    }
  });

  test("is told once where the run lets it come", () => {
    const { bring, messages, told } = announcing(false);
    bring(wide);
    expect(told).toHaveLength(1);
    expect(messages).toHaveLength(1);
  });

  test("a row of 1 MiB is not, and one of a byte more is", () => {
    // The text comes with five bytes before it, and the row counts two for its brackets.
    for (const [bytes, times] of [
      [BATCH_MAX_BYTES - 7, 0],
      [BATCH_MAX_BYTES - 6, 1],
    ]) {
      const { bring, told } = announcing(false);
      bring(large(bytes));
      expect(told).toHaveLength(times);
    }
  });

  test("a row of many values is, however few bytes they take, once they are known to come", () => {
    // The list is a value too.
    for (const [items, times] of [
      [LARGE_FROM_VALUES - 1, 0],
      [LARGE_FROM_VALUES, 1],
    ]) {
      const { reader, run, bring, messages, told } = announcing();
      const many = record([Array.from({ length: items }, () => 1)]);
      bring(many);
      expect(told).toHaveLength(times);
      expect(messages).toHaveLength(1 - times);
      reader.goOn(run);
      expect(messages.map((message) => message.equals(many))).toEqual([true]);
    }
    const { bring, told } = announcing(false);
    bring(record([Array.from({ length: 300_000 }, () => 1)]));
    // Within the list: the first read brings a few values less than the bound.
    expect(told).toEqual([2 * READ]);
  });

  test("a text counts from its head on, with a comma behind it", () => {
    const { bring, told } = announcing(false);
    const first = 600_000;
    // The row's bracket, the first text behind its head of five bytes, the second one's quotes, and two commas.
    const second = BATCH_MAX_BYTES + 1 - (1 + 5 + first + 1) - (2 + 1);
    bring(record([first, second].map((bytes) => new Raw(pack("x".repeat(bytes))))));
    // The read that brings the head of the second.
    expect(told).toEqual([10 * READ]);
  });

  test("one whose large value is dropped as it comes is not", () => {
    const { bring, messages, told } = announcing();
    bring(record([Array.from({ length: 2_000_000 }, () => 1)]));
    expect(told).toEqual([]);
    expect(messages[0].length).toBeLessThan(40);
  });
});

describe("whose statement a connection serves", () => {
  const other: BoltStatement = { wanted: undefined, announce: silent };

  test("another run than the one it serves cannot hold it, let it go on or pass its records over", async () => {
    const { reader, write, messages, asked } = reading();
    for (const call of ["hold", "goOn", "passOver"] as const) reader[call](other);
    await turn();
    expect(asked).toEqual([]);
    reader.hold(RUN);
    reader.goOn(other);
    write(framed(record([1])));
    expect(messages).toEqual([]);
    reader.goOn(RUN);
    expect(messages).toEqual([record([1])]);
  });

  test("the server's last word on a statement ends its run's say, before the driver has told the run", async () => {
    for (const last of [END, pack(new Struct(FAILURE, [{ code: "c", message: "m" }]))]) {
      const { reader, write, asked } = reading((from, message) => {
        if (!message.equals(last)) return;
        for (const call of ["hold", "goOn", "passOver"] as const) from[call](RUN);
      });
      write(Buffer.concat([framed(record([1])), framed(MORE)]));
      reader.hold(RUN);
      reader.goOn(RUN);
      const before = asked.length;
      write(framed(last));
      for (const call of ["hold", "goOn", "passOver"] as const) reader[call](RUN);
      await turn();
      expect(asked.slice(before)).toEqual([]);
    }
  });

  test("a run that passed its records over cannot let the connection go on before the RESET is sent", async () => {
    const { reader, write, messages } = reading();
    reader.passOver(RUN);
    reader.goOn(RUN);
    write(framed(END));
    expect(messages).toEqual([]);
    await turn();
    expect(messages).toEqual([END]);
  });
});

/** The turn of the loop after which a connection whose records are passed over is read on. */
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("passing over", () => {
  /** What a server answers a RESET with. */
  const RESET = success({});

  test("records are dropped, the rest of one half read too, and other messages are handed on", async () => {
    const { reader, write, messages } = reading();
    const whole = framed(record(["x".repeat(1000)]), 100);
    write(whole.subarray(0, 500));
    reader.passOver(RUN);
    await turn();
    write(Buffer.concat([whole.subarray(500), framed(record([2])), framed(END), framed(RESET)]));
    expect(messages).toEqual([END, RESET]);
    write(framed(record([3])));
    expect(messages).toEqual([END, RESET, record([3])]);
  });

  test("nothing is handed on in the turn the RESET is sent in, whether the connection was held or not", async () => {
    for (const held of [true, false]) {
      const { reader, write, messages, asked } = reading((from, message) => {
        if (!message.equals(record([1]))) return;
        if (held) from.hold(RUN);
        else from.passOver(RUN);
      });
      write(Buffer.concat([framed(record([1])), framed(record([2])), framed(END)]));
      if (held) reader.passOver(RUN);
      // The driver sends it some promises later, still in this turn.
      // oxlint-disable-next-line no-await-in-loop -- one promise after the other.
      for (let i = 0; i < 50; i++) await Promise.resolve();
      expect(messages).toEqual([record([1])]);
      await turn();
      expect(messages).toEqual([record([1]), END]);
      expect(asked.at(-1)).toBe("resume");
    }
  });

  test("the end of a batch is told as the result's, so the driver asks for no other", async () => {
    const { reader, write, messages } = reading();
    reader.passOver(RUN);
    await turn();
    write(Buffer.concat([framed(record([1])), framed(MORE), framed(RESET)]));
    expect(messages).toEqual([success({}), RESET]);
    write(framed(MORE));
    expect(messages.at(-1)).toEqual(MORE);
  });

  test("a connection that read too much to be used again is closed with the answer to the RESET", async () => {
    const { reader, write, messages, asked, errors } = reading();
    write(framed(large(CONNECTION_REUSE_MAX_BYTES + 1)));
    reader.passOver(RUN);
    await turn();
    write(framed(END));
    expect(asked).not.toContain("close");
    write(framed(RESET));
    expect(asked).toContain("close");
    expect(messages.slice(1)).toEqual([END, RESET]);
    expect(errors).toEqual([]);
  });

  test("one that goes on reading is closed at once, and whoever waits for it is told", async () => {
    const { reader, write, messages, asked, errors } = reading();
    reader.passOver(RUN);
    await turn();
    const part = framed(large(1_000_000));
    for (let i = 0; i < 10; i++) write(part);
    expect(messages).toEqual([]);
    expect(asked.filter((what) => what === "close")).toHaveLength(1);
    expect(errors).toEqual([new GraphClientError("cancelled", "The rest of a large result was not read")]);
    reader.passOver(RUN);
    reader.goOn(RUN);
    expect(asked.at(-1)).toBe("close");
  });
});

describe("how many records to ask for next", () => {
  /** What the reader answers at the end of a batch, where the driver would ask for `asked`. */
  function asking(asked = 50) {
    const sizes: number[] = [];
    const { reader, write } = reading((from, message) => {
      if (message.equals(MORE)) sizes.push(from.fetchSize(asked));
    });
    /** A batch of `count` records of `bytes` each. */
    const batch = (count: number, bytes: number) => {
      const spare = large(bytes).length - bytes;
      const one = framed(large(bytes - spare));
      write(Buffer.concat([...Array.from({ length: count }, () => one), framed(MORE)]));
    };
    return { reader, write, sizes, batch };
  }

  test("the driver's own number holds where nobody says what is wanted", () => {
    const { sizes, batch } = asking(1000);
    batch(10, 100);
    expect(sizes).toEqual([1000]);
  });

  test("as many as fit into 8 MiB by the average of all that came, no fewer than the driver's, no more than wanted", () => {
    const { reader, sizes, batch } = asking();
    let wanted = 100_000;
    reader.serve({ wanted: () => wanted, announce: silent });
    batch(50, 1_000);
    batch(50, 3_000);
    batch(1, 1_000_000);
    batch(100, 500_000);
    wanted = 7;
    batch(1, 100);
    expect(sizes).toEqual([8_388, 4_194, Math.floor((8_388_608 * 101) / 1_200_000), 50, 7]);
  });

  test("a record whose cells were dropped counts as large as the server sent it", () => {
    const { reader, write, sizes } = asking(1);
    reader.serve({ wanted: () => 1_000, announce: silent });
    write(Buffer.concat([framed(large(2_000_000)), framed(MORE)]));
    expect(sizes).toEqual([4]);
  });

  test("a batch without a record says nothing of their size", () => {
    const { reader, sizes, batch } = asking();
    reader.serve({ wanted: () => 1_000, announce: silent });
    batch(0, 100);
    expect(sizes).toEqual([50]);
  });

  test("nothing of it is left for the connection's next statement", () => {
    const { reader, write, sizes, batch } = asking();
    reader.serve({ wanted: () => 1_000, announce: silent });
    batch(50, 30_000);
    write(framed(END));
    batch(50, 100);
    reader.serve({ wanted: () => 1_000, announce: silent });
    batch(50, 20_000);
    expect(sizes).toEqual([279, 50, Math.floor((8_388_608 * 100) / 1_005_000)]);
  });
});

describe("a connection that read a lot", () => {
  const part = framed(large(1_000_000));

  test("is closed at its statement's end, before that is handed on, and says no failure", () => {
    let closedFirst: boolean | undefined;
    const { write, messages, asked, errors } = reading((_, message) => {
      if (message.equals(END)) closedFirst = asked.includes("close");
    });
    for (let i = 0; i < 5; i++) write(part);
    write(framed(MORE));
    expect(asked).toEqual([]);
    write(framed(END));
    expect(closedFirst).toBe(true);
    expect(messages.at(-1)).toEqual(END);
    expect(errors).toEqual([]);
  });

  test("the count is each statement's own", () => {
    const { write, asked } = reading();
    for (let i = 0; i < 10; i++) write(Buffer.concat([part, framed(END)]));
    expect(asked).toEqual([]);
  });

  test("a statement whose records were passed over does not count for the next", async () => {
    const { reader, write, asked } = reading();
    for (let i = 0; i < 10; i++) {
      reader.serve(RUN);
      write(part);
      reader.passOver(RUN);
      // oxlint-disable-next-line no-await-in-loop -- one statement after the other.
      await turn();
      write(Buffer.concat([framed(END), framed(success({}))]));
    }
    expect(asked).not.toContain("close");
  });
});

describe("what cannot be read", () => {
  test("a message larger than the bound that is no record closes the connection with a sentence", () => {
    const { write, messages, asked, errors } = reading();
    const chunk = Buffer.concat([Buffer.of(0xff, 0xff), Buffer.alloc(0xffff, 0x70)]);
    for (let read = 0; read <= MESSAGE_MAX_BYTES; read += 0xffff) write(chunk);
    expect(messages).toEqual([]);
    expect(asked).toEqual(["close"]);
    expect(errors).toEqual([
      new GraphClientError(
        "connection",
        "The server sent a message larger than 64 MiB that is no record, so the connection was closed",
      ),
    ]);
  });

  test("a large record that is no PackStream closes it with the driver's words", () => {
    const { reader, write, asked, errors } = reading();
    const body = Buffer.concat([Buffer.of(0xb1, 0x71, 0x91), Buffer.alloc(SCANNED_FROM_BYTES, 0xc4)]);
    write(framed(body));
    expect(errors).toEqual([new GraphClientError("query", "Unknown packed value with marker c4")]);
    // Its run has no more say in a connection that is gone.
    reader.goOn(RUN);
    expect(asked).toEqual(["close"]);
  });
});

describe("the connection being read", () => {
  test("is the one whose message the driver has, and none otherwise", () => {
    const connections = new BoltConnections();
    const channel = {
      _conn: { pause: () => undefined, resume: () => undefined },
      startReceiveTimeout: () => undefined,
      stopReceiveTimeout: () => undefined,
      close: async () => undefined,
    };
    const [first, second] = [0, 1].map(() => connections.createDechunker(channel, (message) => message));
    const seen: unknown[] = [];
    second.onmessage = () => seen.push(connections.delivering);
    first.onmessage = () => {
      seen.push(connections.delivering);
      second.write(channelBuffer(framed(END)));
      seen.push(connections.delivering);
    };
    first.write(channelBuffer(framed(END)));
    expect(seen).toEqual([first, second, first]);
    expect(() => connections.delivering).toThrow("outside its message");
  });
});
