/**
 * The frames of a connection: a length of four bytes and a body. A length is held to its bound before a byte of the
 * body has a place, and a body is taken as one buffer, whatever parts it comes in.
 */
import { notZookeeper, tooLarge } from "./errors";

const LENGTH_BYTES = 4;
/** The bytes a reply begins with, and no frame of a server is shorter. */
export const REPLY_HEADER = 16;
/** The most the first frame may have, which is a greeting of 36 or 37 bytes. */
const MAX_FIRST = 1_024;
const MAX_REPLY_MIB = 32;
const MAX_REPLY = MAX_REPLY_MIB * 1_048_576;

export class FrameReader {
  readonly #length = Buffer.alloc(LENGTH_BYTES);
  /** How many bytes of the length, or of the body once it has a place, are there. */
  #filled = 0;
  #body: Buffer | undefined;
  #first = true;

  /** The bodies that `chunk` completes, each made only as it is asked for. */
  *feed(chunk: Buffer): Generator<Buffer, void> {
    for (let at = 0; at < chunk.length;) {
      const target = this.#body ?? this.#length;
      const taken = chunk.copy(target, this.#filled, at);
      at += taken;
      this.#filled += taken;
      if (this.#filled < target.length) return;
      this.#filled = 0;
      if (this.#body === undefined) {
        this.#body = Buffer.allocUnsafe(this.#checked(this.#length.readInt32BE()));
        continue;
      }
      const body = this.#body;
      this.#body = undefined;
      this.#first = false;
      yield body;
    }
  }

  #checked(length: number): number {
    if (length < REPLY_HEADER || (this.#first && length > MAX_FIRST)) throw notZookeeper();
    if (length > MAX_REPLY) {
      throw tooLarge(`The answer is larger than ${MAX_REPLY_MIB} MiB, the most one request may take.`);
    }
    return length;
  }
}

/** `body` behind its length. */
export function frameOf(body: Buffer): Buffer {
  const length = Buffer.allocUnsafe(LENGTH_BYTES);
  length.writeInt32BE(body.length);
  return Buffer.concat([length, body]);
}
