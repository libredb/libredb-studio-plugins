/** Test Connection's cautions: a connection that works, and what will not be there or may fail. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { hasStatus } from "./errors";
import { isReady } from "./monitoring";
import { listDatabases } from "./objects";
import { isTestedVersion } from "./opening";

const NOT_READY = "The server says that it is not ready, so reads may fail.";
const NOT_FOUND = "This tenant has no database of the name in Database, or there is no such tenant.";
const NONE = "This tenant has no database, or there is no such tenant.";

async function cautionOfOne(send: Send, database: string): Promise<CheckCaution | undefined> {
  try {
    await send({ route: "database", database });
    return undefined;
  } catch (error) {
    if (!hasStatus(error, 404) || error.kind !== "query") throw error;
    return { id: "database-not-found", text: NOT_FOUND };
  }
}

async function cautionOfAll(send: Send): Promise<CheckCaution | undefined> {
  return (await listDatabases(send)).length > 0 ? undefined : { id: "no-databases", text: NONE };
}

export async function checkCautions(
  send: Send,
  { version, database }: { readonly version: string; readonly database: string | undefined },
): Promise<readonly CheckCaution[]> {
  const untested = `This server states version ${version}. The provider has been tested with Chroma 1.0.0 and 1.5.9.`;
  const ready = await isReady(send);
  const caution = await (database === undefined ? cautionOfAll(send) : cautionOfOne(send, database));
  return [
    ...(isTestedVersion(version) ? [] : [{ id: "version-not-tested", text: untested }]),
    ...(ready ? [] : [{ id: "not-ready", text: NOT_READY }]),
    ...(caution === undefined ? [] : [caution]),
  ];
}
