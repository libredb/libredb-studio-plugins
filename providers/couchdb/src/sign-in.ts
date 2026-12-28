/**
 * The open's two questions: who the server takes the connection for, and whether it is CouchDB, and which. The first
 * goes to `/_session`, which answers every user, where most other addresses refuse one who is no administrator.
 */
import { memberOf } from "./answer";
import type { Send } from "./client";
import type { ConnectionOptions } from "./connection-options";
import { CouchdbError, notCouchdb } from "./errors";
import { serverText } from "./server-text";

const NOT_READ = "The server did not read the sign-in. A proxy in front of it may take the Authorization header away.";
const VERSION = /^[0-9A-Za-z.+_-]{1,64}$/;

/** The server's version, once it has taken the sign-in. */
export async function signIn(
  send: Send,
  { authorization, secretForms }: Pick<ConnectionOptions, "authorization" | "secretForms">,
): Promise<string> {
  const user = memberOf((await send({ route: "session" })).body, "userCtx");
  const name = memberOf(user, "name");
  if (name !== null && typeof name !== "string") throw notCouchdb();
  if (authorization !== undefined && name === null) throw new CouchdbError("authentication", NOT_READ);
  const { body } = await send({ route: "root" });
  const version = memberOf(body, "version");
  if (memberOf(body, "couchdb") !== "Welcome" || typeof version !== "string" || !VERSION.test(version)) {
    throw notCouchdb();
  }
  return serverText(version, secretForms);
}
