/**
 * Test Connection's cautions: a server of a version nobody tried, and a tree that will be empty with its cause, since
 * an unknown tenant is answered as one without a line.
 */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { isRefusal, isStorageGone, isTooLarge, VictoriaLogsError } from "./errors";
import { TREE_HOURS } from "./functions";
import { listFields } from "./objects";

const TESTED = /^1\./;

/** The caution about what the tree will show, or undefined where it shows something. */
async function aboutTree(send: Send): Promise<CheckCaution | undefined> {
  try {
    if ((await listFields(send)).length > 0) return undefined;
  } catch (error) {
    if (!(error instanceof VictoriaLogsError)) throw error;
    if (!isRefusal(error) && !isTooLarge(error) && !isStorageGone(error)) throw error;
    const said = error.message.endsWith(".") ? error.message : `${error.message}.`;
    return {
      id: "tree-refused",
      text: `${said} The tree reads the last ${TREE_HOURS} hours, so it stays empty here.`,
    };
  }
  return {
    id: "nothing-there",
    text: `This server shows no stream field in the last ${TREE_HOURS} hours. An unknown tenant answers the same: check Tenant.`,
  };
}

export async function checkCautions(send: Send, version: string | undefined): Promise<readonly CheckCaution[]> {
  const untested: CheckCaution | undefined =
    version === undefined || TESTED.test(version)
      ? undefined
      : {
          id: "version-not-tested",
          text: `This server is VictoriaLogs ${version}. The provider was tried with VictoriaLogs 1.40 and 1.57.`,
        };
  return [untested, await aboutTree(send)].filter((caution) => caution !== undefined);
}
