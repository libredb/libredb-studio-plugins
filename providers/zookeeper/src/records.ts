/**
 * The basic types of the protocol, written and read: whole numbers of four and eight bytes, big endian, texts and bytes
 * behind their length, a node's figures and an access list.
 *
 * What is read comes from the other side, so each length is held against the bytes that are left before anything is
 * made of it, and a list is counted before it is built. A record that ends early or late is none of ZooKeeper.
 */
import { notZookeeper, tooLarge } from "./errors";

/** A node's figures, as every read of it brings them. */
export interface Stat {
  readonly czxid: bigint;
  readonly mzxid: bigint;
  readonly ctime: bigint;
  readonly mtime: bigint;
  readonly version: number;
  readonly cversion: number;
  readonly aversion: number;
  readonly ephemeralOwner: bigint;
  readonly dataLength: number;
  readonly numChildren: number;
  readonly pzxid: bigint;
}

/** Who a sign-in is, as an access list and the server name it. */
export interface Identity {
  readonly scheme: string;
  readonly id: string;
}

export interface AccessEntry extends Identity {
  /** The bits of the rights: read 1, write 2, create 4, delete 8, admin 16. */
  readonly permissions: number;
}

/** The most names one list may have, and the most entries of an access list. */
const MAX_NAMES = 1_000_000;
const MAX_ENTRIES = 10_000;
/** The fewest bytes of one: a name's length, and the rights and two lengths of an entry, or two lengths. */
const NAME_BYTES = 4;
const ENTRY_BYTES = 12;
const IDENTITY_BYTES = 8;

const TOO_MANY = "The node has more than 1,000,000 children. Studio cannot list this many.";

export class RecordWriter {
  readonly #parts: Buffer[] = [];

  int32(value: number): this {
    const bytes = Buffer.allocUnsafe(4);
    bytes.writeInt32BE(value);
    return this.#add(bytes);
  }

  int64(value: number): this {
    const bytes = Buffer.allocUnsafe(8);
    bytes.writeBigInt64BE(BigInt(value));
    return this.#add(bytes);
  }

  flag(value: boolean): this {
    return this.#add(Buffer.from([value ? 1 : 0]));
  }

  /** Bytes behind their length; null, which is no value and not an empty one, is the length -1. */
  bytes(value: Buffer | null): this {
    return value === null ? this.int32(-1) : this.int32(value.length).#add(value);
  }

  text(value: string): this {
    return this.bytes(Buffer.from(value, "utf8"));
  }

  accessList(entries: readonly AccessEntry[]): this {
    this.int32(entries.length);
    for (const { permissions, scheme, id } of entries) this.int32(permissions).text(scheme).text(id);
    return this;
  }

  done(): Buffer {
    return Buffer.concat(this.#parts);
  }

  #add(bytes: Buffer): this {
    this.#parts.push(bytes);
    return this;
  }
}

export class RecordReader {
  #at = 0;

  /** `counted` is told how many values a list has before they are made, and may refuse it. */
  constructor(
    readonly record: Buffer,
    readonly counted: (values: number) => void = () => undefined,
  ) {}

  get left(): number {
    return this.record.length - this.#at;
  }

  int32(): number {
    return this.record.readInt32BE(this.#take(4));
  }

  int64(): bigint {
    return this.record.readBigInt64BE(this.#take(8));
  }

  flag(): boolean {
    return this.record[this.#take(1)] === 1;
  }

  /** The bytes themselves and no copy of them, or null where there is no value. */
  bytes(): Buffer | null {
    const length = this.int32();
    if (length === -1) return null;
    if (length < 0) throw notZookeeper();
    const start = this.#take(length);
    return this.record.subarray(start, start + length);
  }

  text(): string {
    const bytes = this.bytes();
    if (bytes === null) throw notZookeeper();
    return bytes.toString("utf8");
  }

  names(): readonly string[] {
    const count = this.int32();
    if (count > MAX_NAMES) throw tooLarge(TOO_MANY);
    return this.#list(count, NAME_BYTES, () => this.text());
  }

  accessList(): readonly AccessEntry[] {
    return this.#list(this.#entries(), ENTRY_BYTES, () => ({
      permissions: this.int32(),
      scheme: this.text(),
      id: this.text(),
    }));
  }

  identities(): readonly Identity[] {
    return this.#list(this.#entries(), IDENTITY_BYTES, () => ({ scheme: this.text(), id: this.text() }));
  }

  stat(): Stat {
    return {
      czxid: this.int64(),
      mzxid: this.int64(),
      ctime: this.int64(),
      mtime: this.int64(),
      version: this.int32(),
      cversion: this.int32(),
      aversion: this.int32(),
      ephemeralOwner: this.int64(),
      dataLength: this.int32(),
      numChildren: this.int32(),
      pzxid: this.int64(),
    };
  }

  /** Refuses what is left behind the last member of a record. */
  end(): void {
    if (this.left > 0) throw notZookeeper();
  }

  #entries(): number {
    const count = this.int32();
    if (count > MAX_ENTRIES) throw notZookeeper();
    return count;
  }

  /** A list of `count` values of at least `each` bytes. */
  #list<T>(count: number, each: number, one: () => T): readonly T[] {
    // A list that is not there is one without entries.
    if (count === -1) return [];
    if (count < 0 || count * each > this.left) throw notZookeeper();
    this.counted(count);
    return Array.from({ length: count }, one);
  }

  /** The place of the next `length` bytes, which are taken. */
  #take(length: number): number {
    if (length > this.left) throw notZookeeper();
    const start = this.#at;
    this.#at += length;
    return start;
  }
}
