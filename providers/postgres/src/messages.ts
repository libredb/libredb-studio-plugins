/**
 * The messages of a connection, each handed to `pg` whole and none held longer than it is needed.
 *
 * `pg`'s parser joins a message that comes in parts in a buffer it doubles, and PostgreSQL sends a row of up to a
 * gigabyte as one message: a value of 30 MB took up to 106 MB here, free only once the garbage collector came by. So a
 * message is collected before the parser sees it, in memory of its own size.
 *
 * A message states its size before its content, so what becomes of a large row is decided while it is still in the
 * server: one that nobody will see is passed over, and its statement is told of any other before its content is taken.
 * One larger than a page can show is refused once it is asked for.
 */
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { BATCH_MAX_BYTES } from "@libredb/provider-sdk/calls";
import type { Connection } from "pg";
import { QueryError } from "./errors";

/**
 * The largest message a connection takes. A row that a page can show is smaller: its bytes as JSON are at most 32 MiB
 * there (`PAGE_MAX_BYTES`), of which a `bytea` takes the most on its way, two hexadecimal digits a byte where the JSON
 * has a third more than the byte.
 */
const MESSAGE_MAX_BYTES = 64 * 1_048_576;

/** What a row larger than that is refused with. */
export const ROW_TOO_LARGE =
  "One row of this result is larger than 64 MiB and cannot be read here. Read a part of its largest value, for example with substring(), or its size with octet_length().";

/** What any other such message is refused with: the first bytes a server of another kind sends read as one. */
const MESSAGE_TOO_LARGE =
  "The server sent a message larger than 64 MiB, which is not read here, so its connection was closed.";

/** From this size on a message has memory of its own, given back at once, instead of a part of what Node shares. */
const OWN_MEMORY_BYTES = 65_536;

/** What a message begins with: its type, a byte, and the length of all that follows that byte, four. */
const HEADER_BYTES = 5;
const DATA_ROW = 0x44;
const READY_FOR_QUERY = 0x5a;

const NOTHING = Buffer.alloc(0);

/** A statement that is told of each row of `BATCH_MAX_BYTES` and more before the row is here. */
export interface LargeRowTaker {
  /** Whether nobody will see the row that comes next: it is not read then, and is counted by this call. */
  passesOver(): boolean;
  /** Takes note that the row that comes next takes `bytes` bytes, and may make the connection wait with it. */
  announce(bytes: number): void;
  /**
   * Fails with `ROW_TOO_LARGE` for the row that comes next, which is not read then either and is counted by this call.
   * The statement goes on, and nobody will see the rest of its rows.
   */
  refuse(): void;
}

const takers = new WeakMap<Connection, LargeRowTaker>();

/** Has `taker` told of the large rows of the statement that `connection` is sent now, until the server ends it. */
export function takesLargeRows(connection: Connection, taker: LargeRowTaker): void {
  takers.set(connection, taker);
}

/** What `pg`'s types leave out of its connection: it reads each stream it is on, the plain one or the one over TLS. */
interface StreamReader {
  attachListeners(stream: Pick<EventEmitter, "on">): void;
}

/** Has `connection`, which reads no stream yet, read its messages whole. */
export function wholeMessages(connection: Connection): void {
  const reader = connection as unknown as StreamReader;
  const read = reader.attachListeners.bind(connection);
  reader.attachListeners = (stream) => read(messagesOf(stream as Socket, connection));
}

/** The bytes of `stream`, what a server sends on `connection`, in parts that hold whole messages. */
function messagesOf(stream: Socket, connection: Connection): EventEmitter {
  const messages = new EventEmitter();
  /** What came of the message that comes now, too little to know its size or before it has memory of its own. */
  let start: Buffer = NOTHING;
  /** The size of that message, 0 where it is not known. */
  let size = 0;
  /** Its memory, and how much of it is filled. */
  let message: Buffer | undefined;
  let filled = 0;
  /** How much is still to come of a row nobody will see. */
  let unseen = 0;

  /** The statement that is told of the message that comes now, where that is a large row. */
  const taker = () => (size >= BATCH_MAX_BYTES && start[0] === DATA_ROW ? takers.get(connection) : undefined);

  /** Lets the message that comes now go by. */
  function passOver(): void {
    unseen = size - start.length;
    size = 0;
    start = NOTHING;
  }

  /** Hands on the whole messages `chunk` begins with, and begins the one that is not. */
  function cut(chunk: Buffer): Buffer {
    const bytes = start.length === 0 ? chunk : Buffer.concat([start, chunk]);
    let end = 0;
    while (bytes.length - end >= HEADER_BYTES) {
      size = 1 + bytes.readUInt32BE(end + 1);
      if (bytes.length - end < size) break;
      if (bytes[end] === READY_FOR_QUERY) takers.delete(connection);
      end += size;
      size = 0;
    }
    if (end > 0) messages.emit("data", bytes.subarray(0, end));
    start = bytes.subarray(end);
    const told = taker();
    if (told?.passesOver()) passOver();
    else told?.announce(size);
    return NOTHING;
  }

  /** Puts what `chunk` has of the message that comes now into its memory, and hands the message on once it is whole. */
  function collect(chunk: Buffer): Buffer {
    if (message === undefined) {
      const told = taker();
      // A row that was announced may not be wanted any more.
      if (told?.passesOver()) {
        passOver();
        return chunk;
      }
      if (size > MESSAGE_MAX_BYTES) {
        if (told === undefined) {
          stream.destroy(new QueryError(start[0] === DATA_ROW ? ROW_TOO_LARGE : MESSAGE_TOO_LARGE));
          return NOTHING;
        }
        told.refuse();
        passOver();
        return chunk;
      }
      message = size < OWN_MEMORY_BYTES ? Buffer.allocUnsafe(size) : Buffer.allocUnsafeSlow(size);
      filled = start.copy(message);
      start = NOTHING;
    }
    const taken = chunk.copy(message, filled);
    filled += taken;
    if (filled === size) {
      const whole = message;
      message = undefined;
      size = 0;
      if (whole[0] === READY_FOR_QUERY) takers.delete(connection);
      messages.emit("data", whole);
      // The values of a row are strings by now, which leaves its bytes to nobody.
      if (whole[0] === DATA_ROW && whole.length >= OWN_MEMORY_BYTES) (whole.buffer as ArrayBuffer).transfer(0);
    }
    return chunk.subarray(taken);
  }

  stream.on("data", (chunk: Buffer) => {
    let rest = chunk;
    while (rest.length > 0) {
      if (unseen > 0) {
        const gone = Math.min(unseen, rest.length);
        unseen -= gone;
        rest = rest.subarray(gone);
      } else {
        rest = size > 0 ? collect(rest) : cut(rest);
      }
    }
  });
  return messages;
}
