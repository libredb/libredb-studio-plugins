/**
 * The connection an open is handed, read into what the transport needs: the account ID and the database ID that name
 * the database in the API's path, and the API token sent as a bearer credential.
 *
 * Each value is checked before anything is sent: the two IDs become path segments of the request, so a value holding
 * anything but letters, digits and hyphens is refused rather than escaped into a path that names another resource.
 */
import type { ConnectionFieldValue, OpenContext } from "@libredb/provider-sdk/calls";
import { providerError } from "@libredb/provider-sdk/errors";

/** What the transport needs of a connection, every field checked. */
export interface D1Connection {
  readonly accountId: string;
  readonly databaseId: string;
  readonly token: string;
}

/** An account ID or a database ID: letters, digits and hyphens, 1 to 64 of them. */
const ID = /^[A-Za-z0-9-]{1,64}$/;

/** A bearer token as an HTTP header value carries it: visible ASCII, no space. */
const TOKEN = /^[\x21-\x7e]{1,1024}$/;

function configError(message: string): Error {
  return providerError("config", { message });
}

/** A text field's trimmed value, or undefined where the connection leaves it unset or empty. */
function textField(value: ConnectionFieldValue | undefined, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw configError(`The D1 connection's ${label} is not text.`);
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function idField(value: ConnectionFieldValue | undefined, label: string): string {
  const id = textField(value, label);
  if (id === undefined) throw configError(`A D1 connection needs its ${label}.`);
  if (!ID.test(id)) {
    throw configError(`The ${label} holds a character other than a letter, a digit or a hyphen, so nothing was sent.`);
  }
  return id;
}

/** The connection's account ID, database ID and API token, each checked. */
export function resolveConnection(ctx: Pick<OpenContext, "connection">): D1Connection {
  const { connection } = ctx;
  const accountId = idField(connection.accountId, "Account ID");
  const databaseId = idField(connection.database, "Database ID");
  const token = textField(connection.password, "API token");
  if (token === undefined) throw configError("A D1 connection needs a Cloudflare API token with the D1 permission.");
  if (!TOKEN.test(token)) {
    throw configError("The API token holds a character an HTTP header cannot carry, so nothing was sent.");
  }
  return { accountId, databaseId, token };
}
