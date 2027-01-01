/** Test Connection's cautions: a version nobody tried, a backup that waits, and a user who may not list the queues. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { Ask } from "./client";
import type { Dialect } from "./dialect";
import type { Opened } from "./open";

const PASSIVE = "This broker is a backup that is not active, so it shows no queue.";
const TREE_REFUSED = "This user may open the broker and may not list its queues, so the tree stays empty.";

export async function checkCautions(
  { product, tried, queues }: Dialect,
  { broker, version, isPassive }: Opened,
  ask: Ask,
): Promise<readonly CheckCaution[]> {
  const [reply] = await ask(queues(broker));
  const refusal = reply?.refusal;
  if (refusal !== undefined && refusal.kind !== "permission" && refusal.reason !== "missing") throw refusal;
  return [
    ...(tried.includes.test(version)
      ? []
      : [
          {
            id: "version-not-tested",
            text: `This broker is ${product.name} ${version}. The provider was tried with ${tried.versions}.`,
          },
        ]),
    ...(isPassive ? [{ id: "passive", text: PASSIVE }] : []),
    ...(refusal?.kind === "permission" ? [{ id: "tree-refused", text: TREE_REFUSED }] : []),
  ];
}
