/**
 * Test Connection's cautions: a server of a version nobody tried, an empty tree with its cause, since the two causes of
 * one look the same, and a server that asks nobody for a key.
 */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { isPermissionRefusal } from "./errors";
import { documentsIn } from "./rows";
import { shownSentence } from "./shown";

const VERSION = /^1\.(\d{1,6})\.\d+/;
const FIRST_MINOR = 35;

function aboutVersion(version: string | undefined): CheckCaution | undefined {
  if (version === undefined) {
    return { id: "version-unknown", text: "This key may not read the server's version." };
  }
  const minor = VERSION.exec(version)?.[1];
  if (minor !== undefined && Number(minor) >= FIRST_MINOR) return undefined;
  return {
    id: "version-not-tested",
    text: `This server is Meilisearch ${shownSentence(version)}. The provider has been tested with 1.35.1 and 1.60.2.`,
  };
}

/** The caution about what the tree will show, or undefined where it shows something. */
async function aboutTree(send: Send): Promise<CheckCaution | undefined> {
  try {
    const { body } = await send({ route: "indexes", params: { limit: "1" } });
    if (documentsIn(body, "results", 1).length > 0) return undefined;
    return { id: "no-indexes", text: "This server has no index, or none this key may read." };
  } catch (error) {
    if (!isPermissionRefusal(error)) throw error;
    return {
      id: "not-listed",
      text: "This key may not list indexes, so the tree stays empty. Name the index in the request.",
    };
  }
}

export async function checkCautions(
  send: Send,
  { version, hasKey }: { readonly version: string | undefined; readonly hasKey: boolean },
): Promise<readonly CheckCaution[]> {
  const open: CheckCaution | undefined = hasKey
    ? undefined
    : {
        id: "no-key-asked",
        text: "The server answers without an API key, so everyone who reaches it can read and change it.",
      };
  return [aboutVersion(version), await aboutTree(send), open].filter((caution) => caution !== undefined);
}
