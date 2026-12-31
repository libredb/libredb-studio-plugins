/**
 * What the open reads: the top level of the catalog, which refuses a wrong credential and a server that is not Dremio,
 * and the version, which Dremio's documentation does not promise and the session does without. No statement is run.
 */
import type { JsonObject } from "./answer";
import type { Client, RequestBounds } from "./client";
import { DremioError } from "./errors";
import { readTop } from "./objects";
import { quoted } from "./refusals";

/** The longest text of the server's that is shown. */
const MAX_TEXT = 128;

export interface ServerInfo {
  readonly version: string | undefined;
  /** The kind of its cluster, where it states one. */
  readonly clusterType: string | undefined;
}

export async function readInfo(client: Client, bounds: RequestBounds): Promise<ServerInfo> {
  let body: JsonObject;
  try {
    ({ body } = await client.send({ operation: "info" }, bounds));
  } catch (error) {
    if (!(error instanceof DremioError) || error.kind === "cancelled" || error.kind === "timeout") throw error;
    return { version: undefined, clusterType: undefined };
  }
  const textOf = (value: unknown): string | undefined => {
    // A cluster without a kind is stated with this word.
    if (typeof value !== "string" || value === "" || value === "null") return undefined;
    return quoted(value, client.secretForms()).slice(0, MAX_TEXT);
  };
  return { version: textOf(body.version), clusterType: textOf(body.clusterType) };
}

export async function openServer(client: Client, bounds: RequestBounds): Promise<ServerInfo> {
  await readTop({ send: (request) => client.send(request, bounds), context: undefined });
  return readInfo(client, bounds);
}
