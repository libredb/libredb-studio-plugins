/**
 * Test Connection's cautions: a server of a version nobody tried, a key that can do more than Studio needs, and an
 * empty tree with its cause, since the causes of one look the same. None says that a key is safe.
 */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { isPermissionRefusal, permitted } from "./errors";
import { listCollections } from "./objects";
import { shownSentence } from "./shown";

const VERSION = /^(\d{1,4})\.(\d{1,4})(?:\.|$)/;

/** Whether `version` is 29.1 or later, and of no major version after 30. */
function isTested(version: string): boolean {
  const [, major, minor] = (VERSION.exec(version) ?? []).map(Number);
  return major === 30 || (major === 29 && (minor ?? 0) >= 1);
}

function aboutVersion(version: string | undefined): CheckCaution | undefined {
  if (version === undefined) {
    return { id: "version-unknown", text: "This key may not read the server's version: that needs debug:list." };
  }
  if (isTested(version)) return undefined;
  return {
    id: "version-not-tested",
    text: `This server is Typesense ${shownSentence(version)}. The provider has been tested with 29.1 and 30.2.`,
  };
}

/** The caution about a key that may read those of others, which one that was made to read does not. */
async function aboutKey(send: Send): Promise<CheckCaution | undefined> {
  return (await permitted(send({ route: "keys" }))) === undefined
    ? undefined
    : {
        id: "admin-key",
        text: "This key may read the server's API keys, so it can probably change everything. Studio writes nothing; a key that only reads is safer.",
      };
}

/** The caution about what the tree will show, or undefined where it shows something. */
async function aboutTree(send: Send): Promise<CheckCaution | undefined> {
  try {
    if ((await listCollections(send)).length > 0) return undefined;
    return { id: "no-collections", text: "This server has no collection, or none this key may read." };
  } catch (error) {
    if (!isPermissionRefusal(error)) throw error;
    return {
      id: "not-listed",
      text: "This key may not list collections, so the tree stays empty. Name the collection in the request.",
    };
  }
}

export async function checkCautions(send: Send, version: string | undefined): Promise<readonly CheckCaution[]> {
  const [key, tree] = await Promise.all([aboutKey(send), aboutTree(send)]);
  return [aboutVersion(version), key, tree].filter((caution) => caution !== undefined);
}
