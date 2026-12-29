/**
 * The open file as the library reads it, its password proved, and what the library throws turned into the codes that
 * leave the reader.
 */
import MDBReader from "mdb-reader";
import type { FailureCode } from "../messages";
import { ReaderFailure } from "./failure";
import type { FileSource } from "./source";

/** What the library throws where a file needs a password it was not given. */
export const WRONG_PASSWORD = "Wrong password";
/** What the library throws for the forms of encryption it does not read, by how each begins. */
export const NOT_DECRYPTED: readonly string[] = [
  "Not implemented yet",
  "Extensible encryption provider is not supported",
  "Unknown encryption",
  "Unsupported encryption",
  "Unsupported hash",
];
/** What the library throws for a column of a type it does not know, `getColumns` as much as a read. */
export const UNKNOWN_TYPE = "Unsupported column type";

/** The versions whose password is a text in the file and no key: Jet 3 and Jet 4. */
const LAST_JET = 1;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : "");

/** The code of what was thrown while a table was read. */
export function failureOf(error: unknown): ReaderFailure {
  if (error instanceof ReaderFailure) return error;
  return new ReaderFailure(messageOf(error) === UNKNOWN_TYPE ? "column-type" : "damaged");
}

function openWith(source: FileSource, password: string | undefined, refused: FailureCode): MDBReader {
  try {
    // The library asks of its buffer what FileSource has and nothing else, which source.test.ts holds.
    return new MDBReader(source as unknown as Buffer, password === undefined ? {} : { password });
  } catch (error) {
    if (error instanceof ReaderFailure) throw error;
    const message = messageOf(error);
    if (message === WRONG_PASSWORD) throw new ReaderFailure(refused);
    if (NOT_DECRYPTED.some((start) => message.startsWith(start))) throw new ReaderFailure("encryption");
    throw failureOf(error);
  }
}

/** Opens the file. A password that is typed for a file without one is refused too. */
export function openDatabase(source: FileSource, password: string | undefined): MDBReader {
  let reader: MDBReader;
  try {
    reader = openWith(source, undefined, "password-missing");
  } catch (error) {
    if (!(error instanceof ReaderFailure) || error.code !== "password-missing" || password === undefined) throw error;
    return openWith(source, password, "password-wrong");
  }
  // The library reads a Jet file whatever its password, so it is compared here. An ACE file it opened has none.
  const own = source[0x14] <= LAST_JET ? reader.getPassword() : null;
  if (own === null && password !== undefined) throw new ReaderFailure("password-unneeded");
  if (own !== null && password === undefined) throw new ReaderFailure("password-missing");
  if (own !== null && password !== own) throw new ReaderFailure("password-wrong");
  return reader;
}
