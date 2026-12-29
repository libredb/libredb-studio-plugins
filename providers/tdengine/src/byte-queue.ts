/**
 * Bytes as they come from a socket, kept in the pieces they came in and joined once for each read, so a large message
 * is not copied again for every piece of it.
 */

/** Pieces under this size are joined as they come, so many tiny ones do not each cost an object of their own. */
const SMALL = 65_536;

export class ByteQueue {
  #pieces: Buffer[] = [];
  #length = 0;

  get length(): number {
    return this.#length;
  }

  push(piece: Buffer): void {
    if (piece.length === 0) return;
    this.#length += piece.length;
    this.#pieces.push(piece);
    // Only a neighbour of about the same size is joined, so each byte is copied a bounded number of times.
    for (let last = this.#pieces.length - 1; last > 0; last -= 1) {
      const [before, after] = [this.#pieces[last - 1]!, this.#pieces[last]!];
      if (after.length >= SMALL || before.length > 2 * after.length) return;
      this.#pieces.splice(last - 1, 2, Buffer.concat([before, after]));
    }
  }

  /** The first `count` bytes, taken out; the queue holds as many. */
  take(count: number): Buffer {
    const taken: Buffer[] = [];
    let missing = count;
    let used = 0;
    while (missing > 0) {
      const piece = this.#pieces[used]!;
      if (piece.length > missing) {
        taken.push(piece.subarray(0, missing));
        this.#pieces[used] = piece.subarray(missing);
        break;
      }
      taken.push(piece);
      missing -= piece.length;
      used += 1;
    }
    this.#pieces.splice(0, used);
    this.#length -= count;
    return taken.length === 1 ? taken[0]! : Buffer.concat(taken, count);
  }

  /** The first `count` bytes, left in; the queue holds as many. */
  peek(count: number): Buffer {
    const first = this.#pieces[0];
    if (count === 0 || (first !== undefined && first.length >= count))
      return (first ?? Buffer.alloc(0)).subarray(0, count);
    const bytes = this.take(count);
    this.#pieces.unshift(bytes);
    this.#length += count;
    return bytes;
  }
}
