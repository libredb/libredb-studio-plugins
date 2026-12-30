/** What an open asks: who the user is, which version answers, and whether the server lowers a request's rights. */
import { isObject, type JsonObject, memberAt, textOf } from "./answer";
import type { Send } from "./client";
import { configError, notHarper, whereAnswered } from "./errors";

export interface ServerFacts {
  /** The version, or undefined where the user may not ask for it or it is not written as Harper writes its own. */
  readonly version: string | undefined;
  readonly superUser: boolean;
  /** Whether the rights a role lists let it change a table, or undefined where the user may not ask for them. */
  readonly mayWrite: boolean | undefined;
}

const VERSION = /^\d{1,4}(?:\.\d{1,4}){1,3}(?:-[A-Za-z0-9.]{1,20})?$/;
const FIRST_MAJOR = 5;
const NOT_LOWERED =
  "This server does not lower the rights of a request, so a super user cannot use a read-only connection. Use a user whose role may only read.";

export const shownVersion = ({ version }: ServerFacts): string => version ?? "unknown";

/** Whether the server is older than 5.4 or does not say, so that fewer forms are sent to it (conditions.ts). */
export function isBefore54({ version }: ServerFacts): boolean {
  const [major = 0, minor = 0] = (version ?? "").split(".").map(Number);
  return major < FIRST_MAJOR || (major === FIRST_MAJOR && minor < 4);
}

const WRITES = ["insert", "update", "delete"];

/** Whether a role of these rights may change a row of any table. */
function writes(permission: unknown): boolean {
  if (!isObject(permission)) throw notHarper();
  return Object.values(permission).some((database) => {
    const tables = memberAt(database, "tables");
    return (
      isObject(tables) && Object.values(tables).some((table) => WRITES.some((right) => memberAt(table, right) === true))
    );
  });
}

/** Who the user is, or undefined where a role with a list of operations lacks this one. */
async function readUser(send: Send): Promise<JsonObject | undefined> {
  const user = await whereAnswered(send({ ask: "user" }));
  if (user === undefined) return undefined;
  if (typeof memberAt(user, "username") !== "string" || typeof memberAt(user, "active") !== "boolean")
    throw notHarper();
  return user as JsonObject;
}

async function readVersion(send: Send): Promise<string | undefined> {
  const version = textOf(memberAt(await whereAnswered(send({ ask: "version" })), "version"));
  if (version === undefined || !VERSION.test(version)) return undefined;
  if (Number.parseInt(version, 10) < FIRST_MAJOR) {
    throw configError(`This server is Harper ${version}. This package is for Harper ${FIRST_MAJOR}.`);
  }
  return version;
}

export async function readFacts(send: Send, readOnly: boolean): Promise<ServerFacts> {
  const user = await readUser(send);
  const version = await readVersion(send);
  const permission = memberAt(user, "role", "permission");
  const superUser = memberAt(permission, "super_user") === true;
  // A member of a request that a server does not know is ignored by it, so the answer has to say that it was heeded.
  if (readOnly && superUser && memberAt(await send({ ask: "userLowered" }), "_impersonated") !== true) {
    throw configError(NOT_LOWERED);
  }
  return { version, superUser, mayWrite: user === undefined ? undefined : writes(permission) };
}
