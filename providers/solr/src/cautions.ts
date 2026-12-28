/**
 * Test Connection's cautions: a server of a version nobody tried, and an empty tree with its cause, since the two
 * causes of one look the same.
 */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { hasStatus, isPermissionRefusal } from "./errors";
import type { Server } from "./monitoring";
import { listNames } from "./objects";
import { shownSentence } from "./shown";

const TESTED = /^(?:9|10)\./;

/** The caution about what the tree will show, or undefined where it shows something. */
async function aboutTree(send: Send, { mode }: Server): Promise<CheckCaution | undefined> {
  try {
    const names = await listNames(send, mode, mode === "std" ? "core" : "collection");
    if (names.length > 0) return undefined;
    return { id: "nothing-there", text: "This server has no collection or core yet." };
  } catch (error) {
    if (hasStatus(error, 401)) {
      return { id: "not-listed", text: `${error.message} Until then the tree stays empty.` };
    }
    if (!isPermissionRefusal(error)) throw error;
    return {
      id: "not-listed",
      text: "This user may not list collections or cores, so the tree stays empty. Grant collection-admin-read or core-admin-read, or name the collection in the editor.",
    };
  }
}

export async function checkCautions(send: Send, server: Server): Promise<readonly CheckCaution[]> {
  const { version } = server;
  const untested: CheckCaution | undefined =
    version === undefined || TESTED.test(version)
      ? undefined
      : {
          id: "version-not-tested",
          text: `This server is Solr ${shownSentence(version)}. The provider has been tested with Solr 9 and 10.`,
        };
  return [untested, await aboutTree(send, server)].filter((caution) => caution !== undefined);
}
