/**
 * How the packets of a connection reach mysql2's parser, for parts of an answer that end anywhere. What a statement
 * makes of its large rows is held over the real driver, in tests/integration/rows-as-asked.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  type LargeRowTaker,
  type PacketConnection,
  readOn,
  rowsByThemselves,
  stopReading,
  takesLargeRows,
} from "../../src/packets";

const KIB = 1_024;
const MIB = 1_048_576;
/** The length of a packet that another one of the same row follows. */
const FULL = 0xffffff;

/** A packet whose content is `length` bytes of `fill`. */
function packet(length: number, number: number, fill = 0x61): Buffer {
  const bytes = Buffer.alloc(4 + length, fill);
  bytes.writeUIntLE(length, 0, 3);
  bytes[3] = number;
  return bytes;
}

/** What mysql2's parser was handed: a part of the answer, or a row by itself, as so many packets from a number on. */
interface Handed {
  readonly bytes: Buffer;
  readonly row?: { readonly packets: number; readonly number: number };
}

const bytesOf = (handed: readonly Handed[]): Buffer => Buffer.concat(handed.map(({ bytes }) => bytes));

/**
 * A connection that notes what mysql2's parser is handed, read as src/packets.ts says; `taker` is its statement.
 * `execute` hands it a part of an answer, `compressed` ones as they come out of their frames.
 */
function connection(taker?: Partial<LargeRowTaker>, { compressed = false } = {}) {
  const handed: Handed[] = [];
  const announced: number[] = [];
  /** The memory of each row handed on by itself. */
  const memories: ArrayBufferLike[] = [];
  const parser = {
    _reusablePacket: {},
    execute: (part: Buffer) => void handed.push({ bytes: Buffer.from(part) }),
    onPacket({ sequenceId, numPackets, buffer, ...place }: Record<string, number> & { buffer: Buffer }) {
      expect(place).toEqual({ start: 0, offset: 4, end: buffer.length });
      handed.push({ bytes: Buffer.from(buffer.subarray(4)), row: { packets: numPackets!, number: sequenceId! } });
      memories.push(buffer.buffer);
    },
  };
  const frames = { execute: () => {} };
  const stream = { pause: () => {}, resume: () => {}, destroy: () => {} };
  const rest = { stream, sequenceId: 0, once: () => {} };
  const core: PacketConnection = compressed
    ? { packetParser: frames, _inflatedPacketsParser: parser, ...rest }
    : { packetParser: parser, ...rest };
  rowsByThemselves(core);
  expect(core.packetParser === frames).toBe(compressed);
  const execute = (part: Buffer) => (core._inflatedPacketsParser ?? core.packetParser).execute(part);
  if (taker !== undefined) {
    takesLargeRows(core, {
      passesOver: () => false,
      announce: (bytes) => void announced.push(bytes),
      keeps: () => false,
      refuse: () => {},
      ...taker,
    });
  }
  return { core, execute, handed, memories, announced };
}

/** `bytes` in two parts, the first one of `at` bytes, or whole. */
const cut = (bytes: Buffer, at: number): Buffer[] =>
  at > 0 && at < bytes.length ? [bytes.subarray(0, at), bytes.subarray(at)] : [bytes];

/** `bytes` in parts of 64 KiB, as they come from a socket, one of which ends at `at`. */
function* partsOf(bytes: Buffer, at = 0): Generator<Buffer> {
  for (let from = 0; from < bytes.length; from += 64 * KIB)
    yield* cut(bytes.subarray(from, from + 64 * KIB), at - from);
}

describe("an answer nobody decides on", () => {
  test("goes to mysql2 as it comes, however large its packets are", () => {
    const answer = Buffer.concat([packet(5, 1), packet(3 * MIB, 2), packet(0, 3), packet(70 * KIB, 4)]);
    const { core, handed } = connection();

    for (const part of partsOf(answer)) core.packetParser.execute(part);

    expect(handed.filter(({ row }) => row !== undefined)).toEqual([]);
    expect(bytesOf(handed).equals(answer)).toBe(true);
  });
});

describe("an answer whose statement decides on its large rows", () => {
  const small = [packet(9, 1, 0x31), packet(300, 2, 0x32)];
  const after = [packet(0, 9), packet(40, 10, 0x33)];

  /** Around each header of `packets`, which begin at `from`: before it, inside it and after it. */
  function* placesAround(packets: readonly Buffer[], from: number): Generator<number> {
    let at = from;
    for (const each of packets) {
      for (let place = at - 1; place <= at + 5; place += 1) yield place;
      at += each.length;
    }
    yield at;
  }

  test.each([
    ["one packet", [packet(100 * KIB, 3, 0x41)], []],
    ["one packet that is announced", [packet(2 * MIB, 3, 0x41)], [2 * MIB + 4]],
    ["three packets", [packet(FULL, 3, 0x41), packet(FULL, 4, 0x42), packet(6, 5, 0x43)], [FULL + 4]],
    ["as many bytes as its packets can hold", [packet(FULL, 3, 0x41), packet(0, 4)], [FULL + 4]],
  ])("hands a row of %s on by itself, wherever the parts of the answer end", (_what, packets, sizes) => {
    const answer = Buffer.concat([...small, ...packets, ...after]);
    const row = Buffer.concat(packets.map((each) => each.subarray(4)));

    for (const end of placesAround(packets, small[0]!.length + small[1]!.length)) {
      const { core, handed, announced } = connection({});
      for (const part of partsOf(answer, end)) core.packetParser.execute(part);

      const place = handed.findIndex((each) => each.row !== undefined);
      expect(handed[place]?.row).toEqual({ packets: packets.length, number: 3 });
      expect(handed[place]!.bytes.equals(row)).toBe(true);
      expect(bytesOf(handed.slice(0, place)).equals(Buffer.concat(small))).toBe(true);
      expect(bytesOf(handed.slice(place + 1)).equals(Buffer.concat(after))).toBe(true);
      expect(announced).toEqual(sizes);
    }
  });

  test("passes over a row nobody will see, wherever the parts of the answer end, and counts its packets", () => {
    const packets = [packet(FULL, 3), packet(FULL, 4), packet(2 * MIB, 5)];
    const answer = Buffer.concat([...small, ...packets, ...after]);

    for (const end of placesAround(packets, small[0]!.length + small[1]!.length)) {
      const { core, handed, announced } = connection({ passesOver: () => true });
      core.sequenceId = 254;
      for (const part of partsOf(answer, end)) core.packetParser.execute(part);

      expect(bytesOf(handed).equals(Buffer.concat([...small, ...after]))).toBe(true);
      expect(announced).toEqual([]);
      expect(core.sequenceId).toBe(1);
    }
  });

  test("passes over one that was announced and is not wanted once the connection goes on", () => {
    const wanted = [true, false];
    const { core, handed, announced } = connection({ passesOver: () => !wanted.shift()! });

    for (const part of partsOf(Buffer.concat([packet(2 * MIB, 1), ...after]))) core.packetParser.execute(part);

    expect(announced).toEqual([2 * MIB + 4]);
    expect(bytesOf(handed).equals(Buffer.concat(after))).toBe(true);
  });

  test("refuses a row of over 64 MiB unless it is not wanted any more", () => {
    const answer = Buffer.concat([...Array.from({ length: 4 }, (_, at) => packet(FULL, at)), packet(100, 4), ...after]);

    for (const isWanted of [true, false]) {
      const asked = [true, true, isWanted];
      let refused = 0;
      const { core, handed } = connection({ passesOver: () => !asked.shift()!, refuse: () => void (refused += 1) });
      for (const part of partsOf(answer)) core.packetParser.execute(part);

      expect(refused).toBe(isWanted ? 1 : 0);
      expect(bytesOf(handed).equals(Buffer.concat(after))).toBe(true);
      expect(core.sequenceId).toBe(5);
    }
  });

  test("is read behind the frames it comes in, where the connection is compressed", () => {
    const row = packet(2 * MIB, 3, 0x41);
    const { execute, handed, announced } = connection({}, { compressed: true });

    for (const part of partsOf(Buffer.concat([...small, row, ...after]))) execute(part);

    expect(handed.find((each) => each.row !== undefined)?.bytes.equals(row.subarray(4))).toBe(true);
    expect(announced).toEqual([2 * MIB + 4]);
  });

  test("does not wait with a row that is here already, for nothing may come after it", () => {
    const { core, handed, announced } = connection({});

    core.packetParser.execute(Buffer.concat([packet(2 * MIB, 1), packet(3, 2)]));

    expect(handed.map(({ bytes, row }) => [bytes.length, row?.packets])).toEqual([
      [2 * MIB, 1],
      [7, undefined],
    ]);
    expect(announced).toEqual([]);
  });

  test("gives the memory of a row back unless its statement needs it", () => {
    const { core, memories } = connection({ keeps: () => memories.length === 2 });

    for (let row = 1; row <= 2; row += 1) for (const part of partsOf(packet(MIB, row))) core.packetParser.execute(part);

    expect(memories.map((memory) => memory.byteLength)).toEqual([0, MIB + 4]);
  });

  test("goes to mysql2 again once the statement ended", () => {
    const { core, handed } = connection({});
    takesLargeRows(core, undefined);

    for (const part of partsOf(packet(2 * MIB, 1))) core.packetParser.execute(part);

    expect(handed.filter(({ row }) => row !== undefined)).toEqual([]);
  });
});

describe("the frames of a compressed connection", () => {
  /** What mysql2 asks and gives the queue of its frames. */
  interface DriverQueue {
    readonly _running: boolean;
    push(frame: (task: { done(): void }) => void): void;
  }

  /** A compressed connection that notes what happens on it: each frame that is inflated, and what its socket is told. */
  function framed() {
    const said: string[] = [];
    const saying = (what: string) => () => void said.push(what);
    const stream = { pause: saying("pause"), resume: saying("resume"), destroy: saying("destroy") };
    const reader = { execute: () => {} };
    const members = { packetParser: reader, _inflatedPacketsParser: reader, stream, sequenceId: 0 };
    const core: PacketConnection & EventEmitter = Object.assign(new EventEmitter(), members);
    rowsByThemselves(core);
    const queue = core.inflateQueue as DriverQueue;
    const inflated: (() => void)[] = [];
    return {
      core,
      queue,
      /** What happened since the last call. */
      happened: () => said.splice(0),
      /** A frame comes. */
      frame(name: string) {
        queue.push(({ done }) => {
          said.push(name);
          inflated.push(done);
        });
      },
      /** The frame that is being inflated is done, and what follows of that has happened. */
      async done() {
        inflated.shift()!();
        await Promise.resolve();
      },
    };
  }

  test("are inflated one after another, and the server is read from once none is left", async () => {
    const { queue, happened, frame, done } = framed();
    expect(queue._running).toBe(false);

    frame("a");
    frame("b");
    expect(happened()).toEqual(["pause", "a", "pause"]);
    await done();
    expect(happened()).toEqual(["b"]);
    // Whatever comes now is behind it.
    expect(queue._running).toBe(true);
    await done();

    expect(happened()).toEqual(["resume"]);
    expect(queue._running).toBe(false);
  });

  test("wait while their connection does, and the ones that come then too", async () => {
    const { core, queue, happened, frame, done } = framed();
    frame("a");
    stopReading(core);
    expect(happened()).toEqual(["pause", "a", "pause"]);

    await done();
    expect(queue._running).toBe(true);
    frame("b");
    expect(happened()).toEqual(["pause"]);

    readOn(core);
    expect(happened()).toEqual(["b"]);
    await done();
    expect(happened()).toEqual(["resume"]);
  });

  test("do not run within one another, however many of them are done at once", async () => {
    const { core, queue } = framed();
    const seen: number[] = [];
    stopReading(core);
    const frames = Array.from({ length: 50_000 }, (_, at) => at);
    for (const at of frames) {
      queue.push(({ done }) => {
        seen.push(at);
        done();
      });
    }

    readOn(core);
    await new Promise((resolve) => setImmediate(resolve));

    expect(seen).toEqual(frames);
  });

  test("have the server read from again only behind the one that is being inflated", async () => {
    const { core, happened, frame, done } = framed();
    frame("a");
    stopReading(core);
    readOn(core);
    expect(happened()).toEqual(["pause", "a", "pause"]);

    await done();
    expect(happened()).toEqual(["resume"]);
  });

  test("keep no socket open where one of them cannot be inflated, for nothing says then that it is done", () => {
    const { core, happened, frame } = framed();
    frame("a");
    expect(happened()).toEqual(["pause", "a"]);

    core.emit("error", new Error("incorrect header check"));

    expect(happened()).toEqual(["destroy"]);
  });
});

test("a connection that is not compressed waits and goes on with its socket", () => {
  const said: string[] = [];
  const stream = { pause: () => void said.push("pause"), resume: () => void said.push("resume"), destroy: () => {} };
  const core: PacketConnection = { packetParser: { execute: () => {} }, stream, sequenceId: 0, once: () => {} };
  rowsByThemselves(core);

  stopReading(core);
  readOn(core);

  expect(said).toEqual(["pause", "resume"]);
  expect(core.inflateQueue).toBeUndefined();
});
