/** Who may use a connection now: one after another, in the order they asked. */
import { stoppedUnsent } from "./errors";
import { unlessStopped } from "./pause";

export class Turns {
  private last: Promise<void> = Promise.resolve();

  /** Settles when it is the caller's turn, and answers what ends it. @throws Where `signal` stopped the wait. */
  async take(signal: AbortSignal): Promise<() => void> {
    const before = this.last;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.last = before.then(() => promise);
    try {
      await unlessStopped(before, signal, stoppedUnsent);
      return resolve;
    } catch (error) {
      resolve();
      throw error;
    }
  }
}
