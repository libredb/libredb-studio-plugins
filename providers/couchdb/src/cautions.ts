/** Test Connection's cautions: a connection that works, and what will not be there or may fail. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { hasStatus, isPermissionRefusal } from "./errors";
import { stateOf } from "./monitoring";
import { listDatabases } from "./objects";

/** The minor versions the package is tested with. */
const TESTED = /^3\.[45]\.\d+$/;
const MAINTENANCE = "This node is in maintenance mode, so a load balancer leaves it out and reads may fail.";
const NOT_BALANCED = "This node serves, and asks load balancers to leave it out.";

async function cautionOfOne(send: Send, database: string): Promise<CheckCaution | undefined> {
  try {
    await send({ route: "database", db: database });
    return undefined;
  } catch (error) {
    if (hasStatus(error, 404)) {
      return { id: "database-not-found", text: "This server has no database of the name in Database." };
    }
    if (!isPermissionRefusal(error)) throw error;
    return { id: "database-not-readable", text: "This user may not read the database in Database." };
  }
}

async function cautionOfAll(send: Send): Promise<CheckCaution | undefined> {
  try {
    const names = await listDatabases(send);
    return names.length > 0 ? undefined : { id: "no-databases", text: "This server has no database yet." };
  } catch (error) {
    if (!isPermissionRefusal(error)) throw error;
    return {
      id: "databases-not-listed",
      text: "This user may not list databases, so the tree stays empty. Fill in Database.",
    };
  }
}

export async function checkCautions(
  send: Send,
  { version, database }: { readonly version: string; readonly database: string | undefined },
): Promise<readonly CheckCaution[]> {
  const untested = `This server is CouchDB ${version}. The provider has been tested with CouchDB 3.4 and 3.5.`;
  const cautions = TESTED.test(version) ? [] : [{ id: "version-not-tested", text: untested }];
  const state = await stateOf(send);
  // Such a node refuses what the other cautions are read from.
  if (state === "maintenance") return [...cautions, { id: "maintenance-mode", text: MAINTENANCE }];
  const caution = await (database === undefined ? cautionOfAll(send) : cautionOfOne(send, database));
  return [
    ...cautions,
    ...(state === "not-balanced" ? [{ id: "not-balanced", text: NOT_BALANCED }] : []),
    ...(caution === undefined ? [] : [caution]),
  ];
}
