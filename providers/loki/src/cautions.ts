/**
 * Test Connection's cautions: a server of a version nobody tried, and a tree that will be empty with its cause, since
 * an unknown tenant is answered as one without a line.
 */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { isRefusal, isTooLarge } from "./errors";
import { TREE_HOURS } from "./functions";
import { listLabels } from "./objects";

const TESTED = /^3\./;

/** The caution about what the tree will show, or undefined where it shows something. */
async function aboutTree(send: Send): Promise<CheckCaution | undefined> {
  try {
    if ((await listLabels(send)).length > 0) return undefined;
  } catch (error) {
    if (!isRefusal(error) && !isTooLarge(error)) throw error;
    const said = error.message.endsWith(".") ? error.message : `${error.message}.`;
    return {
      id: "tree-refused",
      text: `${said} The tree reads the last ${TREE_HOURS} hours, so it stays empty here.`,
    };
  }
  return {
    id: "nothing-there",
    text: `This server shows no label in the last ${TREE_HOURS} hours. An unknown tenant answers the same: check Tenant.`,
  };
}

export async function checkCautions(send: Send, version: string | undefined): Promise<readonly CheckCaution[]> {
  const untested: CheckCaution | undefined =
    version === undefined || TESTED.test(version)
      ? undefined
      : {
          id: "version-not-tested",
          text: `This server is Loki ${version}. The provider was tried with Loki 3.0 and 3.7.`,
        };
  return [untested, await aboutTree(send)].filter((caution) => caution !== undefined);
}
