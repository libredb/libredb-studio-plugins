/**
 * The open's questions: whether this is the REST server of HBase, whether it takes a row and a filter in base64url,
 * which HBase 2.5.9 is the first to do, and whether it reaches the cluster behind it.
 */
import { clusterVersionIn, restVersionIn } from "./answers";
import type { Send } from "./client";
import { HBaseError, isOfOneAnswer } from "./errors";
import { NOT_THE_SERVER } from "./refusals";

const TOO_OLD =
  "This is older than HBase 2.5.9, the first whose REST server takes a row in base64url, so Studio does not use it.";
const NO_VERSION = "The REST server does not say its version, so Studio does not use it.";
const NO_CLUSTER = "The REST server answers, but not the HBase behind it.";

/** Why a REST server of this version is not used, or undefined where it is. */
export function versionRefusal(version: string): string | undefined {
  const [, major, minor, patch, rest = ""] = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?!\d)([\s\S]*)$/.exec(version) ?? [];
  if (major === undefined) return NO_VERSION;
  const place = [major, minor, patch].map(Number);
  const least = [2, 5, 9];
  const at = place.findIndex((number, index) => number !== least[index]);
  const older = at !== -1 && (place[at] as number) < (least[at] as number);
  return older || (place.join(".") === "3.0.0" && /alpha|beta/i.test(rest)) ? TOO_OLD : undefined;
}

/** The version of the cluster. */
export async function openServer(send: Send): Promise<string> {
  const version = restVersionIn((await send({ name: "version" })).body);
  if (version === undefined) throw new HBaseError("connection", NOT_THE_SERVER);
  const refusal = versionRefusal(version);
  if (refusal !== undefined) throw new HBaseError("connection", refusal);
  try {
    return clusterVersionIn((await send({ name: "cluster" })).body);
  } catch (error) {
    if (!isOfOneAnswer(error) || error.kind === "permission") throw error;
    throw new HBaseError("connection", NO_CLUSTER);
  }
}
