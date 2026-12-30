import { SheetsError } from "../../src/errors";

/** What `work` failed with, which has to be a failure of the package's own. */
export async function failure(work: Promise<unknown> | (() => unknown)): Promise<SheetsError> {
  try {
    await (typeof work === "function" ? work() : work);
  } catch (error) {
    if (error instanceof SheetsError) return error;
    throw error;
  }
  throw new Error("expected a failure, and it was answered");
}
