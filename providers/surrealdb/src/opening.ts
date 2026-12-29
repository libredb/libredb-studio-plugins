/** What an open asks: the server's version, which needs no sign-in, and then one read, which does. */
import { ask } from "./ask";
import type { Ending } from "./ending";
import { notSurrealdb } from "./errors";
import type { Client, Send } from "./grpc-client";

export interface ServerVersion {
  /** The version as the server writes it, without its name. */
  readonly text: string;
  /** Whether the server knows a transaction that only reads. */
  readonly readOnlyBlock: boolean;
}

const VERSION = /^surrealdb-((\d{1,4})\.\d{1,4}\.\d{1,6}(?:[-+][A-Za-z0-9.+-]{1,60})?)$/;
/** The first version whose BEGIN takes READ ONLY. */
const READ_ONLY_BLOCK_FROM = 4;

export function versionOf(stated: string): ServerVersion {
  const [, text, major] = VERSION.exec(stated) ?? [];
  if (text === undefined) throw notSurrealdb();
  return { text, readOnlyBlock: Number(major) >= READ_ONLY_BLOCK_FROM };
}

/** Proves the sign-in with a read that names no namespace. */
export async function proveSignIn(send: Send): Promise<void> {
  await ask(send, "RETURN 1", {});
}

export async function readServer(client: Client, ending: () => Ending, send: Send): Promise<ServerVersion> {
  const version = versionOf(await client.version(ending()));
  await proveSignIn(send);
  return version;
}
