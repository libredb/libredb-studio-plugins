/** What a call that may only throw a failure of the package said, so a test names the sentence and the kind at once. */
import { ManticoreError } from "../../src/errors";

export function refused(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    if (!(error instanceof ManticoreError)) throw error;
    if (error.kind !== "refused-before-send") return `${error.kind}: ${error.message}`;
    return error.message;
  }
  throw new Error("nothing was refused");
}
