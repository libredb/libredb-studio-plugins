/** What an open asks: one read, which needs the right to query, and whose answer states the version of rqlite. */
import { rowsOf, textOf } from "./answer";
import type { Send } from "./client";
import { notRqlite } from "./errors";
import { statementOf } from "./texts";

export interface ServerFacts {
  /** The version, or a word for one that is not written as rqlite writes its own. */
  readonly version: string;
  readonly sqliteVersion: string;
}

const VERSION = /^v?(\d{1,4}(?:\.\d{1,4}){1,3}(?:-[A-Za-z0-9.]{1,20})?)$/;
const versionIn = (text: string | undefined): string => VERSION.exec(text ?? "")?.[1] ?? "of an unknown version";

export async function readFacts(send: Send): Promise<ServerFacts> {
  const { version, outcomes } = await send({
    route: "read",
    statements: [statementOf("SELECT sqlite_version() AS version")],
  });
  const sqlite = textOf(rowsOf(outcomes[0], ["version"])[0]?.version);
  if (sqlite === undefined) throw notRqlite();
  return { version: versionIn(version), sqliteVersion: versionIn(sqlite) };
}
