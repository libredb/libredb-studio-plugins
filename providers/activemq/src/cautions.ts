/** Test Connection's cautions: a broker of a version nobody tried, and a user who may not list its queues. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { Dialect } from "./dialect";
import type { Bridge } from "./table";

const TREE_REFUSED = "This user may open the broker and may not list its queues, so the tree stays empty.";

export async function checkCautions(
  { product, tried, queues }: Dialect,
  { broker, ask }: Bridge,
  version: string,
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
    ...(refusal?.kind === "permission" ? [{ id: "tree-refused", text: TREE_REFUSED }] : []),
  ];
}
