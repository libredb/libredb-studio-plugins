/** What the package itself refuses, before anything is sent. */
import { expect } from "bun:test";
import { HarperError } from "../../src/errors";

export function refusedIn(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    if (!(error instanceof HarperError) || error.kind !== "refused-before-send") throw error;
    expect(error.message).toEndWith("Nothing was sent.");
    return error.message;
  }
  throw new Error("nothing was refused");
}
