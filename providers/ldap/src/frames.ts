/**
 * The bytes of a connection as whole messages. The header of a message is read as soon as it is there, so one that is
 * too long is refused before its bytes are waited for, and the pieces of one are joined once.
 */
import { sizeAt, TAG } from "./ber";
import { BOUNDS } from "./bounds";
import { notLdap, tooLarge } from "./errors";

/** The longest header sizeAt reads. */
const HEADER = 6;

export class FrameReader {
  #chunks: Buffer[] = [];
  #have = 0;
  /** The size of the message that is being read, 0 before its header was. */
  #need = 0;

  /** Whether every byte so far was of a whole message. */
  get isEmpty(): boolean {
    return this.#have === 0;
  }

  *feed(chunk: Buffer): Generator<Buffer> {
    this.#chunks.push(chunk);
    this.#have += chunk.length;
    while (this.#have > 0) {
      if (this.#need === 0) {
        if ((this.#chunks[0]?.length ?? 0) < HEADER && this.#chunks.length > 1) this.#join();
        const head = this.#chunks[0] as Buffer;
        if (head[0] !== TAG.sequence) throw notLdap();
        const size = sizeAt(head, 0);
        if (size === undefined) return;
        if (size.whole > BOUNDS.messageBytes) {
          throw tooLarge(
            "An entry of this answer is larger than 16 MiB. Name the attributes to read, without the one that is so large.",
          );
        }
        this.#need = size.whole;
      }
      if (this.#have < this.#need) return;
      const all = this.#join();
      const message = all.subarray(0, this.#need);
      const rest = all.subarray(this.#need);
      this.#chunks = rest.length === 0 ? [] : [rest];
      this.#have = rest.length;
      this.#need = 0;
      yield message;
    }
  }

  #join(): Buffer {
    const all = this.#chunks.length === 1 ? (this.#chunks[0] as Buffer) : Buffer.concat(this.#chunks);
    this.#chunks = [all];
    return all;
  }
}
