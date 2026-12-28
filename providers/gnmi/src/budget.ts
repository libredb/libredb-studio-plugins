/**
 * What one answer may cost, bounded before it is built.
 *
 * Bytes alone do not bound memory: an empty message takes two bytes on the wire and a few hundred once it is an
 * object, a number inside JSON takes one byte and becomes an object too, and a prefix is written once and joined to
 * every update under it. So each of these spends from one budget first, and what is past it is not built.
 */
import { MAX_PARTS } from "./constants";

/** An answer that would cost more than the package builds. */
export class TooManyParts extends Error {
  constructor() {
    super("the answer has more parts than this provider decodes");
    this.name = "TooManyParts";
  }
}

/** The budget of one call, a stream's messages together. */
export class Budget {
  private spent = 0;

  spend(parts: number): void {
    this.spent += parts;
    if (this.spent > MAX_PARTS) throw new TooManyParts();
  }

  /**
   * Whether all that `run` spends fits. Where it does not, it has spent nothing: the message is not built, and what is
   * left belongs to the messages before it, which may still wait to be read.
   */
  fits(run: () => void): boolean {
    const before = this.spent;
    try {
      run();
      return true;
    } catch (error) {
      if (!(error instanceof TooManyParts)) throw error;
      this.spent = before;
      return false;
    }
  }
}
