/**
 * The messages of the server's wire protocol, version 3 of PostgreSQL's: the ones the package sends, written whole, and
 * the server's, cut out of the bytes of a socket.
 *
 * A message is a letter, its length with the length's own four bytes, and its content. What becomes of one is decided
 * by its letter and its length, before a byte of its content is kept. A message that comes in parts is kept in one
 * buffer that at most doubles what came: a list of parts would cost more than its bytes where each part is small, and a
 * buffer of the stated size would be taken on the server's word.
 */
import { MalformedError } from "./errors";

/** The letters the server sends, as its bytes. */
export const LETTER = Object.freeze({
  parsed: 0x31,
  bound: 0x32,
  notification: 0x41,
  complete: 0x43,
  row: 0x44,
  error: 0x45,
  copyIn: 0x47,
  copyOut: 0x48,
  empty: 0x49,
  key: 0x4b,
  notice: 0x4e,
  authentication: 0x52,
  parameter: 0x53,
  columns: 0x54,
  copyBoth: 0x57,
  ready: 0x5a,
  noColumns: 0x6e,
  suspended: 0x73,
});

const LETTERS: ReadonlySet<number> = new Set(Object.values(LETTER));

const HEADER_BYTES = 5;
/** The most any message but a row may be. */
export const MESSAGE_MAX_BYTES = 1024 * 1024;

const ZERO = Buffer.alloc(1);

export function int32(value: number): Buffer {
  const bytes = Buffer.allocUnsafe(4);
  bytes.writeInt32BE(value);
  return bytes;
}

function int16(value: number): Buffer {
  const bytes = Buffer.allocUnsafe(2);
  bytes.writeInt16BE(value);
  return bytes;
}

/** A text as the protocol ends one. No text of a caller's holds a NUL here: each is refused where it comes in. */
function text(value: string): Buffer {
  return Buffer.concat([Buffer.from(value, "utf8"), ZERO]);
}

/** One message of a client: its letter and its content. */
export function message(letter: string, ...content: readonly Buffer[]): Buffer {
  const body = Buffer.concat(content);
  return Buffer.concat([Buffer.from(letter, "latin1"), int32(body.length + 4), body]);
}

/** Asks for TLS, before anything else is sent. */
export const SSL_REQUEST = Buffer.concat([int32(8), int32(80_877_103)]);
const PROTOCOL_VERSION = 196_608;

/** The first message of a session: who it is for, in which database, and how the server writes values. */
export function startup(user: string, database: string): Buffer {
  const parameters = {
    user,
    database,
    client_encoding: "UTF8",
    DateStyle: "ISO",
    extra_float_digits: "2",
    application_name: "LibreDB Studio",
  };
  const body = Buffer.concat([
    int32(PROTOCOL_VERSION),
    ...Object.entries(parameters).flatMap(([name, value]) => [text(name), text(value)]),
    ZERO,
  ]);
  return Buffer.concat([int32(body.length + 4), body]);
}

/** Asks the server, on a connection of its own, to stop what the session `pid` runs. */
export function cancelRequest(pid: number, key: number): Buffer {
  return Buffer.concat([int32(16), int32(80_877_102), int32(pid), int32(key)]);
}

export const SYNC = message("S");
export const TERMINATE = message("X");

/** `varchar`, the type AWS's own driver binds a name with. */
const VARCHAR = 1043;

/** One statement of a flight. */
export interface Statement {
  readonly text: string;
  /** Texts bound to `$1`, `$2` and on. */
  readonly values?: readonly string[];
  /** Whether its columns are asked for. A statement whose rows nobody reads has none. */
  readonly described: boolean;
  /** The most rows the server is asked for, 0 for all of them. */
  readonly limit: number;
}

/** The messages that run one statement, with every value and every column as text. */
export function runs({ text: sql, values = [], described, limit }: Statement): Buffer {
  const cells = values.map((value) => Buffer.from(value, "utf8"));
  return Buffer.concat([
    message("P", ZERO, text(sql), int16(values.length), ...values.map(() => int32(VARCHAR))),
    message(
      "B",
      ZERO,
      ZERO,
      int16(0),
      int16(cells.length),
      ...cells.flatMap((cell) => [int32(cell.length), cell]),
      int16(0),
    ),
    ...(described ? [message("D", Buffer.from("P"), ZERO)] : []),
    message("E", ZERO, int32(limit)),
  ]);
}

/** Reads the content of one message in order, and refuses to read past its end. */
export class Content {
  private at = 0;

  constructor(private readonly bytes: Buffer) {}

  get left(): number {
    return this.bytes.length - this.at;
  }

  take(length: number): Buffer {
    if (length < 0 || length > this.left) throw new MalformedError();
    this.at += length;
    return this.bytes.subarray(this.at - length, this.at);
  }

  int32(): number {
    return this.take(4).readInt32BE();
  }

  int16(): number {
    return this.take(2).readInt16BE();
  }

  byte(): number {
    return this.take(1).readUInt8();
  }

  /** The bytes up to the next zero byte, which is passed. */
  text(): Buffer {
    const end = this.bytes.indexOf(0, this.at);
    if (end === -1) throw new MalformedError();
    const found = this.bytes.subarray(this.at, end);
    this.at = end + 1;
    return found;
  }

  /** @throws {MalformedError} Where something is left. */
  end(): void {
    if (this.left > 0) throw new MalformedError();
  }
}

/** Who the messages of a socket are for. What either of the two throws ends the connection. */
export interface MessageTaker {
  /** Told of a message by its letter and the size of its content. Answers whether the content is to be read. */
  begins(letter: number, size: number): boolean;
  /** The content of a message that is to be read, in memory that is valid within this call alone. */
  takes(letter: number, content: Buffer): void;
}

/** Cuts the messages out of what a socket hands on. */
export class MessageReader {
  private readonly header = Buffer.alloc(HEADER_BYTES);
  private headed = 0;
  /** The message that comes now, once its header is read. */
  private letter: number | undefined;
  private size = 0;
  private wanted = false;
  private held = Buffer.alloc(0);
  private have = 0;

  constructor(private readonly taker: MessageTaker) {}

  /** @throws {MalformedError} For bytes that are no message of the protocol. */
  push(chunk: Buffer): void {
    let rest = chunk;
    while (rest.length > 0) {
      if (this.letter === undefined) rest = this.head(rest);
      if (this.letter !== undefined) rest = this.content(rest);
    }
  }

  private head(chunk: Buffer): Buffer {
    const taken = chunk.copy(this.header, this.headed);
    this.headed += taken;
    if (this.headed < HEADER_BYTES) return chunk.subarray(taken);
    this.headed = 0;
    const letter = this.header.readUInt8();
    const length = this.header.readUInt32BE(1);
    if (!LETTERS.has(letter) || length < 4) throw new MalformedError();
    if (letter !== LETTER.row && length > MESSAGE_MAX_BYTES) throw new MalformedError();
    this.letter = letter;
    this.size = length - 4;
    this.wanted = this.taker.begins(letter, this.size);
    return chunk.subarray(taken);
  }

  private content(chunk: Buffer): Buffer {
    const missing = this.size - this.have;
    const part = chunk.subarray(0, missing);
    if (part.length === missing) {
      let whole = part;
      if (this.wanted && this.have > 0) {
        this.keep(part);
        whole = this.held.subarray(0, this.size);
      }
      const letter = this.letter as number;
      const { wanted } = this;
      this.letter = undefined;
      this.have = 0;
      this.held = Buffer.alloc(0);
      if (wanted) this.taker.takes(letter, whole);
    } else if (this.wanted) {
      this.keep(part);
    } else {
      this.have += part.length;
    }
    return chunk.subarray(part.length);
  }

  private keep(part: Buffer): void {
    const have = this.have + part.length;
    if (have > this.held.length) {
      const grown = Buffer.allocUnsafeSlow(Math.min(this.size, Math.max(have, this.held.length * 2)));
      this.held.copy(grown, 0, 0, this.have);
      this.held = grown;
    }
    part.copy(this.held, this.have);
    this.have = have;
  }
}
