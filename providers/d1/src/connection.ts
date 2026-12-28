/**
 * The connection an open is handed, read into what the transport needs: the account ID and the database ID that name
 * the database in the API's path, and the API token sent as a bearer credential.
 *
 * Each value is checked before anything is sent: the two IDs become path segments of the request, so a value that is
 * not an ID of Cloudflare's own form is refused rather than escaped into a path that names another resource, and a
 * database's name typed for its ID is told apart from an ID the account does not hold.
 */
import type { ConnectionFieldValue, OpenContext } from "@libredb/provider-sdk/calls";
import { providerError } from "@libredb/provider-sdk/errors";

/** What the transport needs of a connection, every field checked. */
export interface D1Connection {
  readonly accountId: string;
  readonly databaseId: string;
  readonly token: string;
}

/** An account ID as Cloudflare writes one. */
const ACCOUNT_ID = /^[0-9a-f]{32}$/i;

/** A database ID, a UUID. */
const DATABASE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

function idField(value: ConnectionFieldValue | undefined, label: string, form: RegExp, formText: string): string {
  const id = textField(value, label);
  if (id === undefined) throw configError(`A D1 connection needs its ${label}.`);
  if (!form.test(id)) throw configError(`The ${label} is not ${formText}, so nothing was sent.`);
  return id;
}

/** The connection's account ID, database ID and API token, each checked. */
export function resolveConnection(ctx: Pick<OpenContext, "connection">): D1Connection {
  const { connection } = ctx;
  const accountId = idField(connection.accountId, "Account ID", ACCOUNT_ID, "the 32 hexadecimal digits of one");
  const databaseId = idField(connection.database, "Database ID", DATABASE_ID, "a UUID (it is not the database's name)");
  const token = textField(connection.password, "API token");
  if (token === undefined) throw configError("A D1 connection needs a Cloudflare API token with the D1 permission.");
  if (!TOKEN.test(token)) {
    throw configError("The API token holds a character an HTTP header cannot carry, so nothing was sent.");
  }
  return { accountId, databaseId, token };
}
