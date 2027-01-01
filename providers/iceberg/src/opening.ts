/**
 * The open's question: whether an Iceberg REST catalog answers under the path, has the warehouse and knows the sign-in.
 *
 * Catalogs word a wrong path and a wrong warehouse in many ways, so no word of theirs is read. The configuration is
 * asked for a second time instead, with the warehouse left out or with one that the package made up: a path that is
 * wrong answers the same to both, and a catalog does not.
 */
import { type CatalogConfig, configIn } from "./catalog-config";
import type { Client, Send } from "./client";
import type { ConnectionOptions } from "./connection-options";
import { IcebergError } from "./errors";
import type { IcebergRequest } from "./requests";
import { shownName } from "./shown";

/** A warehouse no catalog has. */
export const MADE_UP_WAREHOUSE = "studio-warehouse-check";

export interface Opened {
  readonly config: CatalogConfig;
  /** Whether this sign-in may ask for the namespaces. */
  readonly mayList: boolean;
}

type Opening = Pick<ConnectionOptions, "base" | "warehouse" | "namespace" | "signIn">;

const askConfig = async (send: Send, warehouse: string | undefined): Promise<CatalogConfig> =>
  configIn((await send({ name: "config", ...(warehouse === undefined ? {} : { warehouse }) })).body);

/** The failure of an answer that says nothing of the sign-in, or undefined for any other. */
function answered(error: unknown): IcebergError | undefined {
  if (!(error instanceof IcebergError) || error.facts.status === undefined) return undefined;
  return error.kind === "authentication" || error.kind === "permission" ? undefined : error;
}

const isSame = (one: IcebergError, other: IcebergError): boolean =>
  one.facts.status === other.facts.status && one.facts.type === other.facts.type;

/** What a configuration that was not given to this warehouse, or to none, says of the connection. */
async function whyNot(send: Send, { base, warehouse }: Opening, first: IcebergError): Promise<IcebergError> {
  try {
    await askConfig(send, warehouse === undefined ? MADE_UP_WAREHOUSE : undefined);
  } catch (error) {
    const second = answered(error);
    if (second === undefined) return error instanceof IcebergError ? error : first;
    if (isSame(first, second)) {
      if ((first.facts.status ?? 0) >= 500 || first.facts.status === 429) return first;
      const path = base === "" ? "this address" : shownName(base);
      return new IcebergError(
        "connection",
        `Nothing answers as an Iceberg REST catalog at ${path}. Check Host, Port and Path prefix.`,
      );
    }
  }
  return new IcebergError(
    "config",
    warehouse === undefined
      ? "This catalog asks for a warehouse. Fill in Warehouse."
      : `The catalog has no warehouse ${shownName(warehouse)}, or this sign-in may not use it.`,
  );
}

/** The smallest request that shows that the connection reads its catalog. */
export const firstNames = (namespace: Opening["namespace"]): IcebergRequest =>
  namespace === undefined ? { name: "namespaces", pageToken: "", pageSize: 1 } : { name: "namespace", namespace };

export async function openCatalog(send: Send, use: Client["use"], opening: Opening): Promise<Opened> {
  const { warehouse, namespace, signIn } = opening;
  let config: CatalogConfig;
  try {
    config = await askConfig(send, warehouse);
  } catch (error) {
    const first = answered(error);
    if (first !== undefined) throw await whyNot(send, opening, first);
    throw signIn.kind === "none" ? signInAsked(error) : error;
  }
  use(config);
  try {
    await send(firstNames(namespace));
    return { config, mayList: true };
  } catch (error) {
    if (!(error instanceof IcebergError)) throw error;
    if (error.kind === "permission") {
      // The token was given for this client, so the catalog knows who asks.
      if (signIn.kind === "oauth") return { config, mayList: false };
      if (signIn.kind === "none") throw signInAsked(error);
      const sentence =
        namespace === undefined
          ? "The catalog refused this sign-in: it is wrong or has expired, or it may not list namespaces. In the last case set Namespace."
          : "The catalog refused this sign-in: it is wrong or has expired, or it may not read this namespace.";
      throw new IcebergError("authentication", sentence, error.facts);
    }
    const { status } = error.facts;
    if (namespace !== undefined || (status !== 400 && status !== 404)) throw error;
    const name = warehouse === undefined ? "The catalog" : `The catalog ${shownName(warehouse)}`;
    throw new IcebergError(
      "connection",
      `${name} does not exist, or this sign-in may not see it. Check Warehouse, and the branch in Path prefix.`,
      error.facts,
    );
  }
}

/** A refusal of a connection that gave no sign-in. */
function signInAsked(error: unknown): unknown {
  return error instanceof IcebergError && error.kind === "permission"
    ? new IcebergError("authentication", "The catalog asks for a sign-in. Choose one under Sign-in.", error.facts)
    : error;
}
