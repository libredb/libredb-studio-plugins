/** A socket in memory: what is written to it is kept, and a test decides when the network took it and what it answers. */
import { EventEmitter } from "node:events";
import type { DialedSocket } from "../../src/dial";
import { framed } from "./wire";

export class FakeSocket extends EventEmitter implements DialedSocket {
  readonly written: Buffer[] = [];
  /** Holds back the word that a piece was taken, until `take` is called. */
  isSlow = false;
  isDestroyed = false;
  isEnded = false;
  #waiting: ((error?: Error) => void)[] = [];

  write(data: Uint8Array, taken?: (error?: Error | null) => void): boolean {
    this.written.push(Buffer.from(data));
    if (taken !== undefined) this.#waiting.push(taken);
    if (!this.isSlow) setTimeout(() => this.take(), 0);
    return true;
  }

  end(data: Uint8Array): void {
    this.written.push(Buffer.from(data));
    this.isEnded = true;
  }

  destroy(): void {
    this.isDestroyed = true;
  }

  /** The network took what was written so far, or could not. */
  take(error?: Error): void {
    for (const each of this.#waiting.splice(0)) each(error);
  }

  /** The server sends a message. */
  answer(body: Uint8Array): void {
    this.emit("data", framed(Buffer.from(body)));
  }
}
