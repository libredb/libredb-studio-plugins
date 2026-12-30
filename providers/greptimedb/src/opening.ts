/** What an open asks: one read, which proves the sign-in, the database and that a GreptimeDB answers. */
import { ask } from "./answer";
import type { Send } from "./client";
import { GreptimedbError, hasCode, notGreptimedb } from "./errors";
import { DATABASE_NOT_FOUND } from "./refusals";

export const VERSION_QUERY = "SELECT version() AS version, current_user() AS signed_in";
const VERSION = /^\d{1,4}(?:\.\d{1,4}){1,3}(?:-[A-Za-z0-9.]{1,20})?$/;

/** The server's version, or a word for one that is not written as GreptimeDB writes its own. */
export async function readVersion(send: Send): Promise<string> {
  try {
    const [row] = await ask(send, VERSION_QUERY);
    if (typeof row?.version !== "string") throw notGreptimedb();
    return VERSION.test(row.version) ? row.version : "of an unknown version";
  } catch (error) {
    if (hasCode(error, DATABASE_NOT_FOUND)) throw new GreptimedbError("config", error.message, error.facts);
    throw error;
  }
}
