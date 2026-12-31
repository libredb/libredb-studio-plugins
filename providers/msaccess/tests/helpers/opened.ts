/** A sample file as the reader's own modules hold it, in the test's process. */
import { closeSync, openSync } from "node:fs";
import type MDBReader from "mdb-reader";
import { openDatabase } from "../../src/reader/database";
import { FileSource } from "../../src/reader/source";

export function withSource<T>(file: string, work: (source: FileSource, fd: number) => T, checkTime = () => {}): T {
  const fd = openSync(file, "r");
  try {
    return work(new FileSource(fd, checkTime), fd);
  } finally {
    closeSync(fd);
  }
}

export const withDatabase = <T>(file: string, work: (reader: MDBReader) => T, password?: string): T =>
  withSource(file, (source) => work(openDatabase(source, password)));

/** The code a reader's work ends with. */
export function codeOf(work: () => unknown): { readonly code: unknown; readonly takes?: unknown } {
  try {
    work();
  } catch (error) {
    const { code, takes } = error as { code: unknown; takes?: unknown };
    return takes === undefined ? { code } : { code, takes };
  }
  throw new Error("expected a failure");
}
