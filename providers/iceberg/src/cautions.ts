/** Test Connection's cautions: what this sign-in sees of the catalog, and what the catalog sends with a table. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import { bringsKeys, identifiersIn } from "./answers";
import { type CatalogConfig, configIn } from "./catalog-config";
import type { Client, Send } from "./client";
import type { ConnectionOptions } from "./connection-options";
import { IcebergError, isOfOneAnswer } from "./errors";
import { NO_NAMESPACE } from "./notices";
import { MADE_UP_WAREHOUSE } from "./opening";
import { MAX_WALKED, namespacesBelow } from "./walk";

/** In how many namespaces a table is looked for. */
const MAX_LOOKED_IN = 10;

export interface Checked extends Pick<ConnectionOptions, "warehouse" | "namespace"> {
  readonly hasSignIn: boolean;
  readonly config: CatalogConfig;
  readonly mayList: boolean;
  readonly client: Pick<Client, "canAsk">;
}

/** What `work` answers, or undefined where the catalog refused this one thing. */
async function orNone<T>(work: Promise<T>): Promise<T | undefined> {
  try {
    return await work;
  } catch (error) {
    if (!isOfOneAnswer(error)) throw error;
    return undefined;
  }
}

/** Whether the first table that is found comes with a storage key. */
async function sendsKeys(
  send: Send,
  { canAsk }: Checked["client"],
  namespaces: readonly (readonly string[])[],
): Promise<boolean> {
  const askable = namespaces.filter((namespace) => canAsk({ name: "namespace", namespace }));
  for (const namespace of askable.slice(0, MAX_LOOKED_IN)) {
    // oxlint-disable-next-line no-await-in-loop -- the first table ends the search.
    const page = await orNone(send({ name: "tables", namespace, pageToken: "", pageSize: 1 }));
    const [table] = page === undefined ? [] : (identifiersIn(page.body).names[0] ?? []);
    if (table === undefined || !canAsk({ name: "table", namespace, table, snapshots: "refs" })) continue;
    // oxlint-disable-next-line no-await-in-loop -- the first table ends the search.
    const answer = await orNone(send({ name: "table", namespace, table, snapshots: "refs" }));
    if (answer !== undefined) return bringsKeys(answer.body);
  }
  return false;
}

async function takesAnyWarehouse(send: Send, { prefix }: CatalogConfig): Promise<boolean> {
  try {
    return configIn((await send({ name: "config", warehouse: MADE_UP_WAREHOUSE })).body).prefix === prefix;
  } catch (error) {
    // A catalog may refuse a warehouse it does not have with any status.
    if (error instanceof IcebergError && error.facts.status !== undefined) return false;
    throw error;
  }
}

export async function checkCautions(send: Send, checked: Checked): Promise<readonly CheckCaution[]> {
  const { warehouse, namespace, hasSignIn, config, mayList, client } = checked;
  const cautions: CheckCaution[] = [];
  const isTold = (id: string, text: string): void => void cautions.push({ id, text });
  if (!mayList) {
    isTold(
      "not-listed",
      namespace === undefined
        ? "This sign-in may not list namespaces, so the tree stays empty. Set Namespace, or name a table in the editor."
        : "This sign-in may not read the namespace of Namespace.",
    );
  }
  const names = !mayList ? [] : namespace === undefined ? (await namespacesBelow(send, undefined)).names : [namespace];
  if (mayList && names.length === 0) isTold("no-namespaces", NO_NAMESPACE);
  if (names.length > MAX_WALKED) {
    isTold(
      "nested-not-listed",
      `This catalog has more than ${MAX_WALKED} namespaces, so the tree shows the first level alone. Set Namespace to see those below one.`,
    );
  }
  if (!hasSignIn) {
    isTold("no-sign-in", "This catalog answers without a sign-in, so everyone who reaches it can read it.");
  }
  if (warehouse !== undefined && (await takesAnyWarehouse(send, config))) {
    isTold("warehouse-not-checked", "This catalog takes no notice of Warehouse, so a wrong one is not told.");
  }
  if (await sendsKeys(send, client, names)) {
    isTold(
      "keys-sent",
      "This catalog hands out storage keys with a table. Studio drops them and shows none. Give the connection a role that may only read.",
    );
  }
  return cautions;
}
