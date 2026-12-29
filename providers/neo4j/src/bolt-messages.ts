/**
 * The package's reader of a connection's Bolt messages, in the place of the driver's `Dechunker`.
 *
 * The driver reads a connection as fast as its bytes come and hands every record on at once. `BoltMessages` reads the
 * same framing and hands the driver the same messages, and does six things the driver's own cannot:
 *
 * - it is HELD while the rows it brought wait to be read: it reads no message, keeps what the last read of the socket
 *   brought beyond the current one, and reads no more of the socket. The server does not wait for that: it writes the
 *   records it was asked for into a buffer of its own;
 * - so it says how many records to ask for next, in a run whose rows may wait: as many as are likely to fit into
 *   `BATCH_BYTES` there (`fetchSize`);
 * - a record of more than `SCANNED_FROM_BYTES` it reads itself first, which drops the cells that are certain to be
 *   replaced (record-scan.ts);
 * - it tells the run of a record whose row takes more than `BATCH_MAX_BYTES` or holds more than `LARGE_FROM_VALUES`
 *   values, once that much of it is known to come (`BoltStatement.announce`), so that room for the row is made before it
 *   is read, and the rest of it waits at the server until then;
 * - records nobody waits for any more it PASSES OVER: it drops them as they come, unparsed, and past
 *   `CONNECTION_REUSE_MAX_BYTES` of them closes the connection rather than wait for the server to stop;
 * - it closes a connection that read more than `CONNECTION_REUSE_MAX_BYTES` for one statement, once that statement
 *   ended (the SDK says why), before the driver gives it back to its pool.
 *
 * The driver asks its configuration for the reader (`createDechunker`), once for each connection, and the reader for
 * the size of each batch after a statement's first and for the object of each map (`recordOf`): told of its keys one at a
 * time, as the driver tells it, an object with the key 1000 takes 12 KB. These are what patches/ adds to
 * neo4j-driver-bolt-connection.
 *
 * Bolt frames a message as chunks, each a length of two bytes and that many bytes, and ends it with a length of 0. That
 * length alone is a sign of life.
 */
import { BATCH_MAX_BYTES, CONNECTION_REUSE_MAX_BYTES } from "@libredb/provider-sdk/calls";
import { compactRecord } from "@libredb/provider-sdk/values";
import { GraphClientError } from "./client";
import { RecordScan } from "./record-scan";

/** The size from which a record is scanned before the driver reads it; a smaller one is nothing to save. */
export const SCANNED_FROM_BYTES = 65536;
/**
 * The values from which a record is a large one, whatever its size: they take far more memory than their text. Each has a
 * byte at least, so with `SCANNED_FROM_BYTES` no higher than this, a record of more is always scanned.
 */
export const LARGE_FROM_VALUES = 65_536;
/** The most a message that is no record may take; the server's answers beside the records are small. */
export const MESSAGE_MAX_BYTES = 67108864;
/** What the records asked for at a time may take at the server, going by the ones that came. */
const BATCH_BYTES = 8388608;

/** The second byte of a record, the structure's signature. */
const RECORD = 0x71;
/** `has_more: true` in a message's map, by which the server says that a batch ended and the result did not. */
const HAS_MORE = Buffer.from([0x88, ...Buffer.from("has_more"), 0xc3]);
/** A result's end that says nothing of it: SUCCESS with an empty map. */
const END = Buffer.of(0xb1, 0x70, 0xa0);
const NOTHING = Buffer.alloc(0);
const MESSAGE_TOO_LARGE =
  "The server sent a message larger than 64 MiB that is no record, so the connection was closed";

/** The slice of the driver's channel this file uses: its socket and the timeout for a server that says nothing. */
export interface BoltChannel {
  readonly _conn: { pause(): unknown; resume(): unknown };
  /** Set by the driver: takes an error the connection does not survive. */
  onerror?: (error: unknown) => void;
  startReceiveTimeout(): void;
  stopReceiveTimeout(): void;
  close(): Promise<void>;
}

/** The slice of the driver's buffer this file uses. */
export interface BoltBuffer {
  remaining(): number;
  readSlice(length: number): { readonly _buffer: Buffer };
}

/** What the driver's connection does with its `Dechunker`. */
export interface BoltDechunker {
  /** Set by the driver: reads one whole message, and hands a record on before it returns. */
  onmessage: (message: unknown) => void;
  write(bytes: BoltBuffer): void;
  /** How many records to ask for at the end of a batch, where the driver would ask for `asked`. */
  fetchSize(asked: number): number;
  /** Makes the object of a map the driver reads, of the map's entries in their order. */
  readonly recordOf: (entries: readonly (readonly [key: string, value: unknown])[]) => Record<string, unknown>;
}

/** A run whose statement a connection serves (`BoltMessages.serve`). */
export interface BoltStatement {
  /** How many more records it wants, where its batches are to be sized by the records that came (`fetchSize`). */
  readonly wanted: (() => number) | undefined;
  /** The record being read makes a large row. Told once of each, within its message: the run may hold the connection. */
  announce(): void;
}

/** The readers of one client's connections. */
export class BoltConnections {
  private reading: BoltMessages | undefined;

  /**
   * The connection whose message the driver is reading now.
   *
   * The driver does not say which connection a record came over. It hands each one on while it reads the record's
   * message, so the connection being read then is the one to hold while the record's row waits.
   */
  get delivering(): BoltMessages {
    if (this.reading === undefined) throw new Error("The Bolt driver handed a record on outside its message.");
    return this.reading;
  }

  /** The driver configuration's `createDechunker`. */
  readonly createDechunker = (channel: BoltChannel, wrap: (message: Buffer) => unknown): BoltDechunker =>
    new BoltMessages(channel, (reader, message) => {
      const before = this.reading;
      this.reading = reader;
      try {
        reader.onmessage(wrap(message));
      } finally {
        this.reading = before;
      }
    });
}

/** The reader of one connection. */
export class BoltMessages implements BoltDechunker {
  onmessage: (message: unknown) => void = () => undefined;
  readonly recordOf = compactRecord<unknown>;
  /** What the socket brought and no message was read from yet. */
  private unread: Buffer = NOTHING;
  /**
   * The run the connection serves: from the server's first answer to its statement (`serve`) until the server's last word
   * on it, or until the run passes the rest over. No other may hold the connection or let it go on: it waits in the
   * driver's pool then, or serves another.
   */
  private serving: BoltStatement | undefined;
  private held = false;
  /** Whether the records of the statement are dropped, until the server's last word on it. */
  private passing = false;
  /** While records are passed over: the bytes read since, and whether the end of their result came. */
  private passedBytes = 0;
  private resultEnded = false;
  /** Whether the connection is given up, so that nothing of it is read any more. */
  private over = false;
  /** Whether a message is being read, further down the stack. */
  private busy = false;
  /** What the connection read since the last statement ended. */
  private statementBytes = 0;
  /** The records the statement brought, and what they took as the server sent them. */
  private records = 0;
  private recordBytes = 0;

  /** How many bytes of the current chunk are still to come. */
  private chunk = 0;
  /** The current message: its size so far, its second byte, and its bytes or, of a large record, the scan of them. */
  private size = 0;
  private signature: number | undefined;
  private parts: Buffer[] = [];
  private scan: RecordScan | undefined;
  /** Whether the run was told that the current record is a large one. */
  private announced = false;

  constructor(
    private readonly channel: BoltChannel,
    private readonly deliver: (reader: BoltMessages, message: Buffer) => void,
  ) {}

  write(bytes: BoltBuffer): void {
    const { _buffer: read } = bytes.readSlice(bytes.remaining());
    if (this.over) return;
    this.statementBytes += read.length;
    this.passedBytes += read.length;
    this.unread = this.unread.length === 0 ? read : Buffer.concat([this.unread, read]);
    this.readOn();
    if (this.passing && this.passedBytes > CONNECTION_REUSE_MAX_BYTES) {
      this.giveUp(new GraphClientError("cancelled", "The rest of a large result was not read"));
    }
  }

  /**
   * As many as fit into `BATCH_BYTES` by the average size of the statement's records so far, at least `asked`, and never
   * more than are wanted.
   */
  fetchSize(asked: number): number {
    const wanted = this.serving?.wanted;
    if (wanted === undefined || this.records === 0) return asked;
    const fitting = Math.floor((BATCH_BYTES * this.records) / this.recordBytes);
    return Math.min(Math.max(fitting, asked), wanted());
  }

  /** The server's first answer to the statement of `run` is being read: the connection is that run's from here on. */
  serve(run: BoltStatement): void {
    this.serving = run;
  }

  /** Reads no further message until `goOn`. */
  hold(run: BoltStatement): void {
    if (this.serving === run) this.wait();
  }

  /** Reads on after `hold`. The records that were here already may be handed on before this returns. */
  goOn(run: BoltStatement): void {
    if (this.serving === run) this.resume();
  }

  private wait(): void {
    this.held = true;
    this.channel._conn.pause();
    // It is not the server that is silent.
    this.channel.stopReceiveTimeout();
  }

  private resume(): void {
    this.held = false;
    this.channel.startReceiveTimeout();
    this.readOn();
    if (!this.held) this.channel._conn.resume();
  }

  /**
   * Drops every record of the statement from here on, the rest of one that is being read too. For a run whose session is
   * being closed: the driver sends a RESET within this turn, which ends the statement at the server.
   */
  passOver(run: BoltStatement): void {
    if (this.serving !== run) return;
    this.serving = undefined;
    this.passing = true;
    this.passedBytes = 0;
    this.resultEnded = false;
    // Nothing more is read before that RESET: its answer is then always the second that comes, after the result's end,
    // and the server's last word on the statement.
    this.wait();
    setImmediate(() => this.resume());
  }

  private readOn(): void {
    // A record's row that is read at once lets the reader go on from within its message: the loop there does.
    if (this.busy) return;
    this.busy = true;
    try {
      while (!this.held && !this.over && this.step());
    } catch (error) {
      this.giveUp(error);
    } finally {
      this.busy = false;
    }
  }

  /** Reads one length or what is here of one chunk. Answers false where neither is. */
  private step(): boolean {
    if (this.chunk > 0) {
      if (this.unread.length === 0) return false;
      const part = this.unread.subarray(0, this.chunk);
      this.unread = this.unread.subarray(part.length);
      this.chunk -= part.length;
      this.take(part);
      return true;
    }
    if (this.unread.length < 2) return false;
    this.chunk = this.unread.readUInt16BE(0);
    this.unread = this.unread.subarray(2);
    if (this.chunk === 0) this.endMessage();
    return true;
  }

  private take(part: Buffer): void {
    if (this.size < 2 && this.size + part.length >= 2) this.signature = part[1 - this.size];
    this.size += part.length;
    if (this.passing && this.signature === RECORD) {
      this.dropMessage();
    } else if (this.scan !== undefined) {
      this.scan.write(part);
    } else {
      this.parts.push(part);
      if (this.signature !== RECORD) {
        if (this.size > MESSAGE_MAX_BYTES) throw new GraphClientError("connection", MESSAGE_TOO_LARGE);
      } else if (this.size > SCANNED_FROM_BYTES) {
        this.scan = new RecordScan();
        for (const read of this.parts) this.scan.write(read);
        this.parts = [];
      }
    }
    const { scan } = this;
    if (!this.announced && scan !== undefined && (scan.size > BATCH_MAX_BYTES || scan.values > LARGE_FROM_VALUES)) {
      this.announced = true;
      this.serving?.announce();
    }
  }

  private endMessage(): void {
    const { size, signature, parts, scan } = this;
    this.size = 0;
    this.signature = undefined;
    this.announced = false;
    this.dropMessage();
    if (size === 0) return;
    if (signature === RECORD) {
      if (this.passing) return;
      this.records += 1;
      this.recordBytes += size;
      this.deliver(this, scan === undefined ? joined(parts) : scan.end());
      return;
    }
    const message = joined(parts);
    if (this.passing && !this.resultEnded) {
      this.resultEnded = true;
      // At the end of a batch the driver asks for the next one, or has it discarded: the server takes neither after the
      // RESET, so the driver is told that the result ended.
      this.deliver(this, message.includes(HAS_MORE) ? END : message);
      return;
    }
    if (!message.includes(HAS_MORE)) this.endStatement();
    this.deliver(this, message);
  }

  /** The message about to be handed on is the server's last word on a statement. */
  private endStatement(): void {
    if (this.statementBytes > CONNECTION_REUSE_MAX_BYTES) {
      // Nothing waits for the socket to be gone, and this does not fail.
      void this.channel.close();
    }
    this.statementBytes = 0;
    this.records = 0;
    this.recordBytes = 0;
    this.passing = false;
    this.serving = undefined;
  }

  /** Lets go of the current message's bytes. */
  private dropMessage(): void {
    this.parts = [];
    this.scan = undefined;
  }

  /** Ends the connection: everything that waits for an answer of it is told `error`, and the driver's pool drops it. */
  private giveUp(error: unknown): void {
    if (this.over) return;
    this.over = true;
    this.serving = undefined;
    this.unread = NOTHING;
    this.dropMessage();
    void this.channel.close();
    this.channel.onerror?.(error);
  }
}

function joined(parts: readonly Buffer[]): Buffer {
  return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
}
