/**
 * What an answer that is no success becomes. The status and the request decide. The body is a page or a trace, which
 * repeats names, so no sentence quotes it. It is only looked at for the words HBase begins a refusal with: a gateway may
 * answer a write that went through it with a status of its own, and only HBase knows that nothing was written.
 */
import { HBaseError, unsettled, unwritten } from "./errors";
import { type HBaseRequest, writesOf } from "./requests";

const NO_KERBEROS = "Where it asks for Kerberos, this version of Studio cannot sign in.";
const ASKS = `The server asks for a sign-in. Fill in User and Password for a gateway. ${NO_KERBEROS}`;
const REFUSED = `The server refused the user or the password. ${NO_KERBEROS}`;
const READ_ONLY = "The server refused the write: it was started read-only, or its user may not write here.";
const NO_RIGHT = "The server refused the request: its user may not read this.";
const NO_TABLE = "There is no table of this name.";
export const NOT_THE_SERVER =
  "This is not the REST server of HBase. Check Host, Port and Path prefix: the master and the region servers have other ports.";
const GONE = "The table or the column family is gone.";
const CELL =
  "The server refused the cell. A value may be too large: HBase takes 10 MiB by default for a cell with its names.";
const NOT_READ =
  "The server could not read this table. It may be disabled, or one of its regions may not be served right now.";
const NOT_SERVED = "The table is disabled, or its region is not served right now.";

/** The first line of HBase's refusal of a write, by its status. */
const OWN_WORDS: ReadonlyMap<number, RegExp> = new Map([
  [400, /^Bad request(?::|\r?\n|$)/],
  [403, /^Forbidden(?:\r?\n|$)/],
  [404, /^Not found(?:\r?\n|$)/],
]);

export function refusalOf(status: number, text: string, request: HBaseRequest, signsIn: boolean): HBaseError {
  const writes = writesOf(request);
  const { name } = request;
  // A 401 says that the request was not applied (RFC 9110, 15.5.2), and a gateway checks a sign-in before it hands on.
  if (status === 401) return unwritten("authentication", signsIn ? REFUSED : ASKS, writes, status);
  if (status === 403 && !writes) return new HBaseError("permission", NO_RIGHT, undefined, status);
  if (writes) {
    if (OWN_WORDS.get(status)?.test(text) === true) {
      if (status === 403) return unwritten("permission", READ_ONLY, writes, status);
      return unwritten("query", status === 404 ? GONE : CELL, writes, status);
    }
    if (status === 503) return unsettled("database", NOT_SERVED, writes, status);
  }
  if (name === "version" && status === 404) return new HBaseError("connection", NOT_THE_SERVER, undefined, status);
  if (name === "schema" && status === 404) return new HBaseError("query", NO_TABLE, undefined, status);
  if (name === "scan" && (status === 500 || status === 503)) {
    return new HBaseError("database", NOT_READ, undefined, status);
  }
  return unsettled("database", `The server answered with status ${status}.`, writes, status);
}
