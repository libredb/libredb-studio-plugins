import type { FailureCode, ValueRule } from "../messages";

/** What ends a request in the reader. Its code is all that leaves the process. */
export class ReaderFailure extends Error {
  constructor(
    readonly code: FailureCode,
    readonly takes?: ValueRule,
  ) {
    super(code);
    this.name = "ReaderFailure";
  }
}
