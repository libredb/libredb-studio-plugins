/**
 * The file as the library reads it, page by page over the descriptor. The library takes a `Buffer` of the whole file
 * and uses of it the bytes 0 and 0x14, `length`, one `copy` of the first page and one `slice` for each page after it.
 * This class has exactly these, so the memory a read takes does not grow with the file.
 */
import { fstatSync, readSync } from "node:fs";
import { ReaderFailure } from "./failure";

/** What is read at once. The pages of a table often lie beside each other. */
const BLOCK_BYTES = 64 * 1024;
const VERSION_AT = 0x14;

export class FileSource {
  readonly 0: number;
  readonly [VERSION_AT]: number;
  readonly length: number;
  readonly #block = Buffer.allocUnsafeSlow(BLOCK_BYTES);
  readonly #fd: number;
  readonly #check: () => void;
  readonly #changedAt: bigint;
  #from = 0;
  #to = 0;

  constructor(fd: number, check: () => void) {
    this.#fd = fd;
    this.#check = check;
    const { size, mtimeNs } = fstatSync(fd, { bigint: true });
    this.length = Number(size);
    this.#changedAt = mtimeNs;
    const head = this.slice(0, VERSION_AT + 1);
    if (head.length <= VERSION_AT) throw new ReaderFailure("damaged");
    this[0] = head[0]!;
    this[VERSION_AT] = head[VERSION_AT]!;
  }

  /** A copy of the bytes, since the library changes some of what it is given in place. */
  slice(start: number, end: number): Buffer {
    this.#check();
    const to = Math.min(end, this.length);
    if (to <= start) return Buffer.alloc(0);
    if (start < this.#from || to > this.#to) this.#read(start);
    if (to > this.#to) throw new RangeError("A slice is larger than a block.");
    return Buffer.from(this.#block.subarray(start - this.#from, to - this.#from));
  }

  copy(target: Buffer, at: number, start: number, end: number): number {
    return this.slice(start, end).copy(target, at);
  }

  /** Refuses the file where its size or its time of change is another than at the start. */
  assertUnchanged(): void {
    const { size, mtimeNs } = fstatSync(this.#fd, { bigint: true });
    if (Number(size) !== this.length || mtimeNs !== this.#changedAt) throw new ReaderFailure("changed");
  }

  #read(start: number): void {
    const wanted = Math.min(BLOCK_BYTES, this.length - start);
    this.#from = start;
    this.#to = start;
    let at = 0;
    while (at < wanted) {
      const read = readSync(this.#fd, this.#block, at, wanted - at, start + at);
      if (read === 0) throw new ReaderFailure("changed");
      at += read;
    }
    this.#to = start + at;
  }
}
