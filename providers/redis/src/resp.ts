/**
 * The package's reader of RESP2, the protocol every connection speaks (`redisDriverOptions`), handed to ioredis as the
 * reply decoder of each connection (`createReplyDecoder`, the patch's hook in ioredis's DataHandler).
 *
 * ioredis's own decoder answers a reply once it holds all of it. RESP2 says the size of everything first, `$<bytes>`
 * before a value and `*<count>` before a list, so this one tells a sink of each part as it comes, and asks it whether a
 * value is wanted before a byte of it is kept. What is not wanted is read past and never stands in memory.
 *
 * A reply goes to the connection's own sink where it has one for it (run-reply.ts), which leaves nothing to answer the
 * command with but that it ended. Any other is gathered whole, in the form ioredis's decoder gives it under
 * `stringNumbers`: a text as its bytes, an integer as its digits, an error inside a list as a `ReplyError`. It is
 * gathered up to `WHOLE_REPLY_MAX_BYTES`; the rest of a larger one is read past and its command fails
 * (`ReplyTooLargeError`), and the connection goes on with the next reply.
 */
import { ReplyError } from "ioredis";

const MIB = 1_048_576;

/** The most a reply may take that is gathered whole, counted as `VALUE_BYTES` says. */
export const WHOLE_REPLY_MAX_BYTES = 16 * MIB;

/** What a value takes in a reply held in memory beside its own bytes: a small one takes about this much as an object. */
export const VALUE_BYTES = 128;

/** The longest line: a status, an error or an integer, the only parts whose size nothing says before they come. */
const LINE_MAX_BYTES = WHOLE_REPLY_MAX_BYTES;

/** The most elements a list may have: as many as a JavaScript array holds. */
const LIST_MAX = 2 ** 32 - 1;

/** How much is shown of what a server sent that no command waits for. */
const UNASKED_SHOWN_BYTES = 80;

/** A value of a reply that is no list: a text's bytes, an integer's digits, nil, or an error inside a list. */
export type ReplyValue = Buffer | string | null | Error;

/** What is told of one reply, in the order it comes. */
export interface ReplySink {
  /** A list of `count` elements begins, which come next. */
  list(count: number): void;
  /** The list that began last and has not ended has all its elements. */
  listEnd(): void;
  /** A value of `bytes` bytes comes: whether it is wanted. One that is not is never told. */
  wants(bytes: number): boolean;
  value(value: ReplyValue): void;
}

/** What ioredis takes of a reply once it ended, as its DataHandler hands it to a decoder. */
export interface ReplyCallbacks {
  onReply(reply: unknown): void;
  onErrorReply(error: Error): void;
}

/** A reply decoder as ioredis drives it. */
export interface ReplyDecoder {
  write(chunk: Buffer): void;
}

/** The failure of a command whose reply was not gathered, since it is larger than what is held of one. */
export class ReplyTooLargeError extends Error {
  /** `bytes` is what the reply took when its reading stopped. */
  constructor(readonly bytes: number) {
    super(
      `the reply is larger than the ${WHOLE_REPLY_MAX_BYTES / MIB} MiB that are held of one here. The editor reads a large reply a part at a time.`,
    );
    this.name = "ReplyTooLargeError";
  }
}

/** A reply, or an element of one, put together from its parts. */
export class ReplyBuilder {
  /** What it takes so far, a list's elements counted as it begins. */
  bytes = 0;
  /** The first part, which holds every later one. */
  reply: unknown;
  private readonly open: unknown[][] = [];

  /** Whether every list that began has ended. */
  get whole(): boolean {
    return this.open.length === 0;
  }

  list(count: number): void {
    const list: unknown[] = [];
    this.value(list);
    this.open.push(list);
    this.bytes += count * VALUE_BYTES;
  }

  listEnd(): void {
    this.open.pop();
  }

  value(value: unknown): void {
    const list = this.open.at(-1);
    if (list === undefined) this.reply = value;
    else list.push(value);
  }
}

/** The sink of a reply gathered whole, up to `WHOLE_REPLY_MAX_BYTES`. */
class WholeReply implements ReplySink {
  /** The reply so far, or, in its place, that it is too large. */
  private gathered: ReplyBuilder | ReplyTooLargeError = new ReplyBuilder();

  list(count: number): void {
    if (this.gathered instanceof ReplyTooLargeError) return;
    this.gathered.list(count);
    this.goesOn(this.gathered);
  }

  listEnd(): void {
    if (this.gathered instanceof ReplyBuilder) this.gathered.listEnd();
  }

  wants(bytes: number): boolean {
    if (this.gathered instanceof ReplyTooLargeError) return false;
    this.gathered.bytes += bytes;
    return this.goesOn(this.gathered);
  }

  value(value: ReplyValue): void {
    if (this.gathered instanceof ReplyBuilder) this.gathered.value(value);
  }

  /** Answers ioredis's command. */
  answer(callbacks: ReplyCallbacks): void {
    if (this.gathered instanceof ReplyBuilder) callbacks.onReply(this.gathered.reply);
    else callbacks.onErrorReply(this.gathered);
  }

  /** Whether the reply is still within the bound. */
  private goesOn({ bytes }: ReplyBuilder): boolean {
    if (bytes <= WHOLE_REPLY_MAX_BYTES) return true;
    this.gathered = new ReplyTooLargeError(bytes);
    return false;
  }
}

const CR = 13;
const LF = 10;
const STATUS = 43;
const ERROR = 45;
const INTEGER = 58;
const TEXT = 36;
const LIST = 42;

/** A server's error line as ioredis raises it. */
function serverError(line: string): Error {
  return new (ReplyError as new (message: string) => Error)(line);
}

/** The size a `$` or a `*` states, -1 for nil. */
function statedSize(digits: string): number {
  if (!/^(?:\d+|-1)$/.test(digits)) throw new Error(`Invalid RESP size ${JSON.stringify(digits.slice(0, 40))}`);
  return Number(digits);
}

/**
 * The decoder of one connection. `sinkOf` is asked as each reply begins for the sink it goes to; one that has none is
 * gathered whole for ioredis. What a peer that does not speak RESP2 sends is thrown, which ioredis takes down its
 * fatal-error path: the command fails with it and the connection closes. So is a reply that begins where `awaited`
 * says that no command waits for one: whose answer the next one is could not be told any more. After either, nothing
 * more is read.
 */
export function replyDecoder(
  callbacks: ReplyCallbacks,
  awaited: () => boolean,
  sinkOf: () => ReplySink | undefined,
): ReplyDecoder {
  /** The sink of the reply that is being read, and what gathers it where that is for ioredis. */
  let sink: ReplySink | undefined;
  let whole: WholeReply | undefined;
  /** For each list that has not ended, how many of its elements are still to come. */
  const open: number[] = [];
  /** The start of a line whose end has not come. */
  let line: Buffer[] = [];
  let lineBytes = 0;
  /** The text being read: how many bytes of it are to come, its line end among them, and where they are kept. */
  let text: { left: number; readonly size: number; readonly kept: Buffer | undefined } | undefined;
  /** Whether something was thrown, after which the driver closes the connection and may still hand over what came. */
  let failed = false;

  /** The sink of the reply a part of which came. */
  function told(): ReplySink {
    if (sink !== undefined) return sink;
    const own = sinkOf();
    if (own === undefined) whole = new WholeReply();
    sink = own ?? (whole as WholeReply);
    return sink;
  }

  function replyEnded(): void {
    const gathered = whole;
    sink = undefined;
    whole = undefined;
    if (gathered === undefined) callbacks.onReply(null);
    else gathered.answer(callbacks);
  }

  /** An element, or the reply itself, came whole: ends each list it was the last of. */
  function came(to: ReplySink): void {
    for (;;) {
      const left = open.pop();
      if (left === undefined) return replyEnded();
      if (left > 1) {
        open.push(left - 1);
        return;
      }
      to.listEnd();
    }
  }

  function valueCame(bytes: number, value: () => ReplyValue): void {
    const to = told();
    if (to.wants(bytes)) to.value(value());
    came(to);
  }

  function listCame(count: number): void {
    if (count > LIST_MAX) throw new Error(`A RESP list of ${count} elements is longer than any that can be read`);
    const to = told();
    to.list(count);
    if (count > 0) {
      open.push(count);
      return;
    }
    to.listEnd();
    came(to);
  }

  /** Takes a line, `from` its type on and up to its line end. */
  function lineCame(bytes: Buffer, from: number, to: number): void {
    const type = bytes[from]!;
    const start = from + 1;
    switch (type) {
      case TEXT: {
        const size = statedSize(bytes.toString("latin1", start, to));
        if (size === -1) return valueCame(0, () => null);
        const wanted = told().wants(size);
        // Of a large one, the memory is taken as its bytes are written to it.
        text = { left: size + 2, size, kept: wanted ? Buffer.allocUnsafe(size) : undefined };
        return;
      }
      case LIST: {
        const count = statedSize(bytes.toString("latin1", start, to));
        return count === -1 ? valueCame(0, () => null) : listCame(count);
      }
      case INTEGER:
        return valueCame(to - start, () => bytes.toString("latin1", start, to));
      case STATUS:
        return valueCame(to - start, () => Buffer.from(bytes.subarray(start, to)));
      case ERROR: {
        const error = serverError(bytes.toString("utf8", start, to));
        // The answer of the command itself where no list is open: no part of a reply a sink would be told of.
        if (open.length > 0) return valueCame(to - start, () => error);
        return callbacks.onErrorReply(error);
      }
      default:
        throw new Error(`Unknown RESP type ${type} ${JSON.stringify(String.fromCharCode(type))}`);
    }
  }

  /** Reads the line that begins, or goes on, at `at`, and answers where the bytes after it are. */
  function readLine(chunk: Buffer, at: number): number {
    let end = at;
    while (end < chunk.length && chunk[end] !== LF) end += 1;
    if (lineBytes + end - at > LINE_MAX_BYTES) throw new Error(`A RESP line is longer than ${LINE_MAX_BYTES} bytes`);
    if (end === chunk.length) {
      line.push(Buffer.from(chunk.subarray(at)));
      lineBytes += end - at;
      return end;
    }
    let bytes = chunk;
    let from = at;
    let to = end;
    if (line.length > 0) {
      bytes = Buffer.concat([...line, chunk.subarray(at, end)]);
      from = 0;
      to = bytes.length;
      line = [];
      lineBytes = 0;
    }
    if (to - from < 2 || bytes[to - 1] !== CR) throw new Error("Expected CRLF at the end of a RESP line");
    lineCame(bytes, from, to - 1);
    return end + 1;
  }

  /** Reads on in the text being read, and answers where the bytes after it are. */
  function readText(chunk: Buffer, at: number, reading: NonNullable<typeof text>): number {
    const end = Math.min(at + reading.left, chunk.length);
    const { size, kept } = reading;
    const read = size + 2 - reading.left;
    if (read < size) kept?.set(chunk.subarray(at, Math.min(at + size - read, end)), read);
    for (let place = Math.max(read, size); place < read + end - at; place += 1) {
      const byte = chunk[at + place - read];
      if (byte !== (place === size ? CR : LF)) {
        throw new Error(`Expected CRLF after length-prefixed string, got byte ${byte}`);
      }
    }
    reading.left -= end - at;
    if (reading.left > 0) return end;
    text = undefined;
    const to = told();
    if (kept !== undefined) to.value(kept);
    came(to);
    return end;
  }

  function readFrom(chunk: Buffer, at: number): number {
    if (text !== undefined) return readText(chunk, at, text);
    if (open.length === 0 && line.length === 0 && !awaited()) {
      const shown = chunk.toString("latin1", at, at + UNASKED_SHOWN_BYTES);
      throw new Error(`The server sent what no command waits for: ${JSON.stringify(shown)}`);
    }
    return readLine(chunk, at);
  }

  return {
    write(chunk) {
      if (failed) return;
      try {
        for (let at = 0; at < chunk.length;) at = readFrom(chunk, at);
      } catch (error) {
        failed = true;
        throw error;
      }
    },
  };
}
