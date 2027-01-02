/** What an open asks, which needs the sign-in and works for a user without any right. */
import { ask } from "./answer";
import type { Send } from "./client";
import { notCratedb } from "./errors";

export interface ServerFacts {
  /** The version, such as 6.5.4. */
  readonly version: string;
  /** The user the server took the connection for. */
  readonly user: string;
  /** The schema a name without one is looked up in. */
  readonly schema: string;
}

const VERSION = /^CrateDB (\d{1,4}(?:\.\d{1,4}){1,3}(?:-[A-Za-z0-9.]{1,20})?)(?= |$)/;

export async function readFacts(send: Send): Promise<ServerFacts> {
  const rows = await ask(send, "SELECT version() AS version, current_user AS name, current_schema AS schema");
  const [{ version: text, name, schema } = {}] = rows;
  const version = typeof text === "string" ? VERSION.exec(text)?.[1] : undefined;
  if (version === undefined || typeof name !== "string" || typeof schema !== "string") throw notCratedb();
  return { version, user: name, schema };
}
