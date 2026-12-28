/**
 * The large rows of a caller's statement, each in memory of its own or in none.
 *
 * mysql2's parser takes every packet as it comes: it holds the parts of a large one until the last is here, joins them
 * in a copy and reads the row from that, and all of it is free only once the garbage collector came by. A row has no
 * other bound than the server's, a gigabyte. A packet says how long it is before its content, though, so what becomes of
 * a large row is decided while it is still in the server: one that nobody will see is passed over, and its statement is
 * told of any other before it is read. It is then collected in memory of its size, given back as soon as mysql2 has read
 * the row.
 *
 * `rowsByThemselves` puts this between a connection and mysql2's parser. Every other packet goes to that parser as it
 * comes.
 *
 * On a compressed connection the packets come out of frames, each of up to 16 MiB, which mysql2 inflates first: what is
 * in one frame is here before anything is decided on it. `FrameQueue` stands before that too: it has them inflated one
 * after another, and none while the connection waits.
 *
 * A packet begins with the length of its content, three bytes, and its number, one. A row of 16 MiB and more comes in
 * several: each but the last one is as long as a packet can be.
 */
import { BATCH_MAX_BYTES } from "@libredb/provider-sdk/calls";
import { ROW_MAX_BYTES } from "./connection";

const HEADER_BYTES = 4;
/** The length of a packet that is followed by another one of the same row. */
const FULL_PACKET_BYTES = 0xffffff;

/** From this size on a packet of a row that is still to come has memory of its own. */
const OWN_MEMORY_BYTES = 65_536;

const NOTHING = Buffer.alloc(0);

/** What reads the packets of a connection: it is handed what the server sent, in the parts it came in. */
interface PacketReader {
  execute(part: Buffer): void;
}

/** Where a packet is, as mysql2 reads it, or several that are one row: how many, and the first one's number. */
interface DriverPacket {
  sequenceId: number;
  numPackets: number;
  buffer: Buffer;
  start: number;
  offset: number;
  end: number;
}

/** mysql2's own reader. It hands each packet on in the one it has for all of them. */
interface PacketParser extends PacketReader {
  readonly _reusablePacket: DriverPacket;
  onPacket(packet: DriverPacket): void;
}

/** A frame as mysql2 reads it, once: how many bytes it inflates to, 0 where it is not compressed, and then its content. */
interface Frame {
  readonly sequenceId: number;
  readonly numPackets: number;
  readInt24(): number;
  readBuffer(): Buffer;
}

/** The slice of mysql2's callback connection its packets are read through. */
export interface PacketConnection {
  /**
   * mysql2's parser, until `rowsByThemselves` puts another reader before it. Looked up at each part. On a compressed
   * connection it reads the frames, and hands what they hold to `_inflatedPacketsParser`.
   */
  packetParser: PacketReader;
  _inflatedPacketsParser?: PacketReader;
  /** What takes a frame of a compressed connection. Looked up at each. */
  _handleCompressedPacket?(frame: Frame): void;
  /** Where mysql2 has a frame inflated on another thread: a `FrameQueue`, once `rowsByThemselves` ran. */
  inflateQueue?: unknown;
  /** Read at each use: another one takes its place as TLS begins. */
  readonly stream: { pause(): unknown; resume(): unknown; destroy(): unknown };
  /** The number the next packet is to have: mysql2 counts the ones it is handed, and warns of any other number. */
  sequenceId: number;
  /** Tells of the failure that ended the connection. */
  once(event: "error", listener: () => void): unknown;
}

/** A statement that decides what becomes of its large rows. */
export interface LargeRowTaker {
  /** Whether nobody will see the row that comes next: it is not read then, and is counted by this call. */
  passesOver(): boolean;
  /** Takes note that the row that comes next takes `bytes` bytes or more, and may make the connection wait with it. */
  announce(bytes: number): void;
  /** Whether `memory`, in which the binary values of the row that came last lie, is still needed for them. */
  keeps(memory: ArrayBufferLike): boolean;
  /**
   * Takes note that the row that comes next is larger than `ROW_MAX_BYTES`: it is not read then either, and is counted
   * by this call. The statement goes on, and nobody will see the rest of its rows.
   */
  refuse(): void;
}

const takers = new WeakMap<PacketConnection, LargeRowTaker>();

/** Has `taker` decide on the large rows `core` is sent from now on, and mysql2 where there is none. */
export function takesLargeRows(core: PacketConnection, taker: LargeRowTaker | undefined): void {
  if (taker === undefined) takers.delete(core);
  else takers.set(core, taker);
}

/** Has the large rows of `core`, which is open and has nothing to read, taken as this file says. */
export function rowsByThemselves(core: PacketConnection): void {
  const compressed = core._inflatedPacketsParser !== undefined;
  const place = compressed ? "_inflatedPacketsParser" : "packetParser";
  const reading = read(core, core[place] as PacketParser);
  reading.next();
  core[place] = { execute: (part) => void reading.next(part) };
  const inflate = core._handleCompressedPacket;
  if (inflate === undefined) return;
  const frames = new FrameQueue(core, (frame) => inflate.call(core, frame));
  core.inflateQueue = frames;
  core._handleCompressedPacket = (frame) => frames.take(frame);
  core.once("error", () => {
    // Such as a frame that cannot be inflated. Nothing after it is of use, and mysql2 only ends its side then and reads
    // on until the server ended the other, which a socket that waits never comes to.
    core._handleCompressedPacket = () => {};
    frames.clear();
    core.stream.destroy();
  });
}

/** The frames of `core`, where it is compressed. */
const framesOf = (core: PacketConnection): FrameQueue | undefined =>
  core.inflateQueue instanceof FrameQueue ? core.inflateQueue : undefined;

/**
 * Makes `core` wait: its server is not read from until `readOn`. It is the socket that waits, and not mysql2 (its own
 * `pause`), which would keep back the packets of what already came: a statement would then not know which of its results
 * a large row is of.
 */
export function stopReading(core: PacketConnection): void {
  framesOf(core)?.hold();
  core.stream.pause();
}

/** Has `core` go on after `stopReading`. */
export function readOn(core: PacketConnection): void {
  const frames = framesOf(core);
  if (frames === undefined) core.stream.resume();
  else frames.letGo();
}

/**
 * The frames of a compressed connection that came and were not inflated yet.
 *
 * mysql2 inflates each as it comes: a small one at once, and a larger one on another thread, behind which it queues the
 * ones that follow. It goes on with them while the connection waits, and by then the socket has brought all that the
 * kernel held: megabytes, which may be a hundred times as many once they are inflated. This hands it a frame only while
 * the connection does not wait and nothing of the one before is left, and has the socket read only once there is none.
 */
class FrameQueue {
  private readonly frames: Frame[] = [];
  /** Whether a frame is being inflated on another thread. */
  private inflates = false;
  private waits = false;
  private handsOn = false;

  /** mysql2's question, whether a frame has to be queued however small it is: the one it is handed has none before it. */
  readonly _running = false;

  constructor(
    private readonly core: PacketConnection,
    private readonly inflate: (frame: Frame) => void,
  ) {}

  /** Takes a frame that came. */
  take(frame: Frame): void {
    // mysql2 reads every frame through the same object.
    const { sequenceId, numPackets } = frame;
    const inflatesTo = frame.readInt24();
    const content = frame.readBuffer();
    this.frames.push({ sequenceId, numPackets, readInt24: () => inflatesTo, readBuffer: () => content });
    this.next();
    if (this.frames.length > 0) this.core.stream.pause();
  }

  /** What mysql2 calls for a larger frame: `inflate` has it inflated on another thread and hands on what it held. */
  push(inflate: (task: { readonly done: () => void }) => void): void {
    this.inflates = true;
    inflate({
      done: () => {
        this.inflates = false;
        this.next();
      },
    });
  }

  hold(): void {
    this.waits = true;
  }

  letGo(): void {
    this.waits = false;
    this.next();
  }

  clear(): void {
    this.frames.length = 0;
  }

  private next(): void {
    // What a small frame held is read within the loop, and may let the connection go on.
    if (this.handsOn) return;
    this.handsOn = true;
    while (!this.waits && !this.inflates) {
      const frame = this.frames.shift();
      if (frame === undefined) {
        this.core.stream.resume();
        break;
      }
      this.inflate(frame);
    }
    this.handsOn = false;
  }
}

/** A step in the reading of a connection: it takes the parts that come, each at a `yield`. */
type Reading<Answer> = Generator<void, Answer, Buffer>;

/** The length of the packet that begins at `at`. */
const lengthAt = (bytes: Buffer, at: number): number => bytes.readUIntLE(at, 3);

/** Reads `core` for as long as it is open. */
function* read(core: PacketConnection, parser: PacketParser): Reading<never> {
  let bytes: Buffer = NOTHING;
  for (;;) {
    bytes = yield* withHeader(bytes);
    // Up to the first packet of a size that matters, which may be past what is here.
    let end = 0;
    while (bytes.length - end >= HEADER_BYTES && lengthAt(bytes, end) < OWN_MEMORY_BYTES) {
      end += HEADER_BYTES + lengthAt(bytes, end);
    }
    if (end > 0) {
      bytes = yield* handOn(parser, bytes, end);
      continue;
    }
    const taker = takers.get(core);
    bytes = yield* taker === undefined
      ? handOn(parser, bytes, HEADER_BYTES + lengthAt(bytes, 0))
      : takeRow(core, parser, taker, bytes);
  }
}

/** `bytes` with as much of what comes next as the header they begin with takes. */
function* withHeader(bytes: Buffer): Reading<Buffer> {
  let held = bytes;
  while (held.length < HEADER_BYTES) {
    const part = yield;
    held = held.length === 0 ? part : Buffer.concat([held, part]);
  }
  return held;
}

/** Hands `parser` the first `count` bytes from `bytes` on, as they come, and answers what is here after them. */
function* handOn(parser: PacketReader, bytes: Buffer, count: number): Reading<Buffer> {
  let held = bytes;
  let left = count;
  while (held.length < left) {
    parser.execute(held);
    left -= held.length;
    held = yield;
  }
  parser.execute(held.subarray(0, left));
  return held.subarray(left);
}

/** Has `taker` decide on the row `bytes` begin with, and answers what is here after it. */
function* takeRow(core: PacketConnection, parser: PacketParser, taker: LargeRowTaker, bytes: Buffer): Reading<Buffer> {
  let held = bytes;
  const size = HEADER_BYTES + lengthAt(held, 0);
  if (size >= BATCH_MAX_BYTES && held.length < size) {
    if (taker.passesOver()) return yield* passOver(core, held);
    taker.announce(size);
    const part = yield;
    held = Buffer.concat([held, part]);
    // Nobody may want it any more, now that the connection goes on.
    if (taker.passesOver()) return yield* passOver(core, held);
  }
  const packets: Buffer[] = [];
  let content = 0;
  let length: number;
  do {
    held = yield* withHeader(held);
    length = lengthAt(held, 0);
    content += length;
    if (content > ROW_MAX_BYTES) {
      for (const packet of packets) giveBack(packet);
      core.sequenceId = (core.sequenceId + packets.length) % 256;
      if (!taker.passesOver()) taker.refuse();
      return yield* passOver(core, held);
    }
    const packet = Buffer.allocUnsafeSlow(HEADER_BYTES + length);
    held = yield* fill(packet, held);
    packets.push(packet);
  } while (length === FULL_PACKET_BYTES);
  // Not through `execute`, which holds several packets while it joins them.
  const row = packets.length === 1 ? packets[0]! : joined(packets, HEADER_BYTES + content);
  const { _reusablePacket: packet } = parser;
  Object.assign(packet, { sequenceId: row[3], numPackets: packets.length });
  Object.assign(packet, { buffer: row, start: 0, offset: HEADER_BYTES, end: row.length });
  parser.onPacket(packet);
  // Every other value is a copy.
  if (!taker.keeps(row.buffer)) giveBack(row);
  return held;
}

/** The row of `packets` in one of `size` bytes with the first one's header, the memory of each given back. */
function joined(packets: readonly Buffer[], size: number): Buffer {
  const row = Buffer.allocUnsafeSlow(size);
  let end = 0;
  for (const packet of packets) {
    end += packet.copy(row, end, end === 0 ? 0 : HEADER_BYTES);
    giveBack(packet);
  }
  return row;
}

/** Passes over the row `bytes` begin with, and answers what is here after it. */
function* passOver(core: PacketConnection, bytes: Buffer): Reading<Buffer> {
  let held = bytes;
  let length: number;
  do {
    held = yield* withHeader(held);
    length = lengthAt(held, 0);
    let left = HEADER_BYTES + length;
    while (held.length < left) {
      left -= held.length;
      held = yield;
    }
    held = held.subarray(left);
    core.sequenceId = (core.sequenceId + 1) % 256;
  } while (length === FULL_PACKET_BYTES);
  return held;
}

/** Fills `memory` from `bytes` and what comes next, and answers what is here after that. */
function* fill(memory: Buffer, bytes: Buffer): Reading<Buffer> {
  let held = bytes;
  let filled = 0;
  for (;;) {
    const taken = held.copy(memory, filled);
    filled += taken;
    if (filled === memory.length) return held.subarray(taken);
    held = yield;
  }
}

/** Gives the memory of `packet`, which has it for itself, back at once. */
function giveBack(packet: Buffer): void {
  (packet.buffer as ArrayBuffer).transfer(0);
}
