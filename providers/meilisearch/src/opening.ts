/**
 * The open's question: whether the server is Meilisearch and takes the key. A key is made for some actions, and none of
 * them is common to all, so what the server refuses is asked for in another way until one is allowed.
 */
import type { Client, Send } from "./client";
import { hasStatus, MeilisearchError, permitted } from "./errors";
import { versionIn } from "./monitoring";

/** The index a key that may only search is tried on. It need not be there, and a search makes none. */
const TRIED = "studio-sign-in-check";
const REFUSED =
  "The server refused the API key: it is wrong or has expired, or it may neither list indexes nor search.";

/** Whether the key may search: another index than this one counts too, which the refusal then says by its name. */
async function maySearch(send: Send): Promise<boolean> {
  try {
    await send({ route: "search", index: TRIED, body: '{"q":"","limit":0}' });
    return true;
  } catch (error) {
    if (hasStatus(error, 404) && error.kind === "query") return true;
    if (hasStatus(error, 403)) return error.words?.includes(TRIED) === true;
    throw error;
  }
}

/** The version as the package shows it, or undefined where the key may not read it. */
export async function openServer(send: Send, shows: Client["shows"]): Promise<string | undefined> {
  const version = await permitted(send({ route: "version" }));
  if (version !== undefined) return versionIn(version.body, shows);
  if ((await permitted(send({ route: "indexes", params: { limit: "1" } }))) !== undefined) return undefined;
  if (await maySearch(send)) return undefined;
  throw new MeilisearchError("authentication", REFUSED);
}
