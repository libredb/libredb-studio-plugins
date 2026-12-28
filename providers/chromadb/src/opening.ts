/**
 * The open's two questions: whether the server is Chroma with the API this package speaks, and whether it takes the
 * sign-in for the databases. A server without a gateway in front of it takes every sign-in and none.
 */
import type { Send } from "./client";
import { ChromadbError, hasStatus, isPermissionRefusal, notChroma } from "./errors";
import { listDatabases } from "./objects";
import { quotedText } from "./refusals";

const NO_VERSION_2 = "The server has no version 2 of Chroma's API at this address. Check Host and Port.";
/** What each release from 1.0.0 on states, whatever it is. */
const EVERY_RELEASE = "1.0.0";

/** Whether `version` is the one text the releases this package was tested with state. */
export const isTestedVersion = (version: string): boolean => version === "1.x";

async function versionOf(send: Send, secretForms: readonly string[]): Promise<string> {
  try {
    const { body } = await send({ route: "version" });
    if (typeof body !== "string" || body === "") throw notChroma();
    return body === EVERY_RELEASE ? "1.x" : quotedText(body, secretForms).slice(0, 64);
  } catch (error) {
    if (hasStatus(error, 404) || hasStatus(error, 410)) throw new ChromadbError("connection", NO_VERSION_2);
    throw error;
  }
}

/** The version as the package shows it, once the server has taken the sign-in. */
export async function openServer(
  send: Send,
  { database, secretForms }: { readonly database: string | undefined; readonly secretForms: readonly string[] },
): Promise<string> {
  const version = await versionOf(send, secretForms);
  if (database === undefined) {
    try {
      await listDatabases(send);
    } catch (error) {
      if (!isPermissionRefusal(error)) throw error;
      throw new ChromadbError("permission", `${error.message} Fill in Database to work in one of them.`);
    }
    return version;
  }
  try {
    await send({ route: "database", database });
  } catch (error) {
    // Test Connection says that it is not there; the connection stands all the same.
    if (!hasStatus(error, 404) || error.kind !== "query") throw error;
  }
  return version;
}
