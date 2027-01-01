/**
 * Test Connection's cautions: a server of a version nobody tried, a sign-in that may read no stream, whose every query
 * is refused, and a storage that does not answer whole.
 */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { isRefusal } from "./errors";
import { STORAGE_RED } from "./notices";
import { listStreams } from "./objects";
import { NO_STREAM } from "./refusals";
import { storageWord } from "./storage";

const TESTED = /^[67]\./;

/** Whether the tree will show nothing, or the sentence of the refusal that keeps it empty. */
async function aboutTree(send: Send): Promise<CheckCaution | undefined> {
  try {
    return (await listStreams(send)).length > 0 ? undefined : { id: "nothing-there", text: NO_STREAM };
  } catch (error) {
    if (!isRefusal(error)) throw error;
    return { id: "tree-refused", text: `${error.message} The tree stays empty here.` };
  }
}

export async function checkCautions(send: Send, version: string): Promise<readonly CheckCaution[]> {
  const [tree, storage] = await Promise.all([aboutTree(send), storageWord(send)]);
  const untested = {
    id: "version-not-tested",
    text: `This server is Graylog ${version}. The provider was tried with Graylog 6.0 and 7.2.`,
  };
  return [
    TESTED.test(version) ? undefined : untested,
    tree,
    storage === "red" ? { id: "storage-red", text: STORAGE_RED } : undefined,
  ].filter((caution) => caution !== undefined);
}
