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
  /** What mysql2 calls to have a frame inflated on another thread. */
  interface DriverQueue {
    readonly _running: boolean;
    push(inflate: (task: { done(): void }) => void): void;
  }
  interface DriverFrame {
    sequenceId: number;
    numPackets: number;
    readInt24(): number;
    readBuffer(): Buffer;
  }

  /** A compressed connection that notes what is read of its frames, each named by its content. */
  function framed() {
    const read: string[] = [];
    const elsewhere: (() => void)[] = [];
    const socket = { flows: true, open: true };
    /** What reading a frame has the connection do. */
    const atFrame = new Map<string, () => void>();
    let depth = 0;
    const reads = (name: string): void => {
      depth += 1;
      expect(depth).toBe(1);
      read.push(name);
      atFrame.get(name)?.();
      depth -= 1;
    };
    const parser = { execute: () => {} };
    const core: PacketConnection & EventEmitter = Object.assign(new EventEmitter(), {
      packetParser: parser,
      _inflatedPacketsParser: parser,
      stream: {
        pause: () => (socket.flows = false),
        resume: () => (socket.flows = true),
        destroy: () => (socket.open = false),
      },
      sequenceId: 0,
      /** As mysql2 does: a frame that inflates to 16 KiB and less at once, where none is before it. */
      _handleCompressedPacket(this: PacketConnection, frame: DriverFrame) {
        const { sequenceId, numPackets } = frame;
        const large = frame.readInt24() > 16 * KIB;
        const name = `${frame.readBuffer().toString()} ${sequenceId} ${numPackets}`;
        const queue = this.inflateQueue as DriverQueue;
        if (!large && !queue._running) reads(name);
        else queue.push(({ done }) => void elsewhere.push(() => (reads(name), done())));
      },
    });
    rowsByThemselves(core);
    // mysql2 has one object for every frame, and reads each member of its content once.
    const reused = {} as DriverFrame;
    let number = 0;
    return {
      core,
      read,
      socket,
      atFrame,
      /** A frame comes, which inflates to `bytes` bytes. */
      frame(name: string, bytes = KIB) {
        number += 1;
        const content = [Buffer.from(name)];
        Object.assign(reused, { sequenceId: number, numPackets: 1, readInt24: () => bytes });
        reused.readBuffer = () => content.pop()!;
        core._handleCompressedPacket!(reused);
      },
      /** The frame on the other thread is inflated. */
      inflated: () => elsewhere.shift()!(),
    };
  }

  test("are read as they come, and the server is read from all along", () => {
    const { read, socket, frame } = framed();

    frame("a");
    frame("b");

    expect([read, socket.flows]).toEqual([["a 1 1", "b 2 1"], true]);
  });

  test("wait behind one that is inflated on another thread, and the server is read from once none is left", () => {
    const { read, socket, frame, inflated } = framed();

    frame("a", 20 * KIB);
    frame("b");
    frame("c", 20 * KIB);
    frame("d");
    expect([read, socket.flows]).toEqual([[], false]);
    inflated();
    expect([read, socket.flows]).toEqual([["a 1 1", "b 2 1"], false]);
    inflated();

    expect([read, socket.flows]).toEqual([["a 1 1", "b 2 1", "c 3 1", "d 4 1"], true]);
  });

  test("wait while their connection does, the ones that come then too", () => {
    const { core, read, socket, frame, inflated } = framed();
    frame("a", 20 * KIB);
    stopReading(core);
    expect(socket.flows).toBe(false);

    // What is being inflated is read still.
    inflated();
    frame("b");
    frame("c", 20 * KIB);
    expect([read, socket.flows]).toEqual([["a 1 1"], false]);

    readOn(core);
    expect([read, socket.flows]).toEqual([["a 1 1", "b 2 1"], false]);
    inflated();
    expect([read, socket.flows]).toEqual([["a 1 1", "b 2 1", "c 3 1"], true]);
  });

  test("wait from the one on whose rows the connection has to wait", () => {
    const { core, read, socket, atFrame, frame } = framed();
    atFrame.set("b 2 1", () => stopReading(core));

    for (const name of ["a", "b", "c", "d"]) frame(name);
    expect([read, socket.flows]).toEqual([["a 1 1", "b 2 1"], false]);
    readOn(core);

    expect([read, socket.flows]).toEqual([["a 1 1", "b 2 1", "c 3 1", "d 4 1"], true]);
  });

  test("are not read within one another where the rows of one let the connection go on", () => {
    const { core, read, socket, atFrame, frame } = framed();
    const goesOn = () => {
      stopReading(core);
      readOn(core);
    };
    atFrame.set("a 1 1", goesOn);
    atFrame.set("c 3 1", goesOn);

    frame("a");
    stopReading(core);
    for (const name of ["b", "c", "d"]) frame(name);
    readOn(core);

    expect([read, socket.flows]).toEqual([["a 1 1", "b 2 1", "c 3 1", "d 4 1"], true]);
  });

  test("of a connection that failed are neither kept nor read, and its socket is closed", () => {
    const { core, read, socket, frame } = framed();
    // One that cannot be inflated is never done.
    frame("a", 20 * KIB);
    frame("b");

    core.emit("error", new Error("incorrect header check"));
    frame("c");
    readOn(core);

    expect([read, socket.open]).toEqual([[], false]);
  });

  test("of a small one that cannot be inflated the ones after it are not read either", () => {
    const { core, read, socket, atFrame, frame } = framed();
    stopReading(core);
    for (const name of ["a", "b", "c"]) frame(name);
    atFrame.set("b 2 1", () => void core.emit("error", new Error("incorrect header check")));

    readOn(core);
    frame("d");

    expect([read, socket.open]).toEqual([["a 1 1", "b 2 1"], false]);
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
