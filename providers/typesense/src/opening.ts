/**
 * The open's question: whether the server is a Typesense that is ready, and whether it takes the key. A key is made for
 * some actions, and none of them is common to all, so what the server refuses is asked for in another way until one is
 * allowed.
 */
import type { Client, Send } from "./client";
import { hasCause, isPermissionRefusal, permitted, TypesenseError } from "./errors";
import { askHealth, versionIn } from "./monitoring";

/** The collection a key that may only search is tried on. It need not be there: the key is looked at first. */
const TRIED = "studio-sign-in-check";

const NO_KEY = "No API key is set, and the server asks for one.";
const REFUSED = "The server refused the API key: it is wrong or expired, or it may";
const NOT_THIS = `${REFUSED} not search the collection in Collection.`;
const NOT_ALL = `${REFUSED} only search named collections. In that case put one of them in Collection.`;

/** Whether the key may search `collection`, be it there or not. */
async function maySearch(send: Send, collection: string): Promise<boolean> {
  const search = { collection, q: "*", limit: 0, enable_analytics: false, remote_embedding_num_tries: 0 };
  try {
    await send({ route: "search", name: collection, body: JSON.stringify({ searches: [search] }) });
    return true;
  } catch (error) {
    if (hasCause(error, "no-object")) return true;
    if (isPermissionRefusal(error)) return false;
    throw error;
  }
}

/** The version as the package shows it, or undefined where the key may not read it. */
export async function openServer(
  send: Send,
  { shows, hasKey, collection }: { shows: Client["shows"]; hasKey: boolean; collection: string | undefined },
): Promise<string | undefined> {
  await askHealth(send);
  const debug = await permitted(send({ route: "debug" }));
  if (debug !== undefined) return versionIn(debug.body, shows);
  const list = { route: "collections", params: { limit: "1", exclude_fields: "fields" } } as const;
  if ((await permitted(send(list))) !== undefined) return undefined;
  if (await maySearch(send, collection ?? TRIED)) return undefined;
  if (!hasKey) throw new TypesenseError("authentication", NO_KEY);
  throw new TypesenseError("authentication", collection === undefined ? NOT_ALL : NOT_THIS);
}
