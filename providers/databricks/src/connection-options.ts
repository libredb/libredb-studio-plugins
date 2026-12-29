/**
 * The connection's fields as the client uses them: the workspace's address, the warehouse statements run on, and the
 * credential. Everything a connection is refused for is refused here, before a transport exists, and no refusal repeats
 * a credential.
 *
 * TLS is no choice: a workspace answers over HTTPS under a name Databricks holds, so its certificate is always checked
 * with the runtime's own authorities.
 */
import type { ConnectionFieldValues, TlsSettings } from "@libredb/provider-sdk/calls";
import type { HttpOrigin, TlsMaterial } from "@libredb/provider-sdk/net";
import { configError } from "./errors";
import { secretForms } from "./server-text";
import { readWarehouse } from "./warehouse-path";
import { isShared, readWorkspaceHost } from "./workspace-host";

export interface ConnectionInput {
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings | undefined;
}

/** How the connection signs in: with a token it was given, or with the ones it asks for as a service principal. */
export type SignIn =
  | { readonly kind: "token"; readonly token: string }
  | { readonly kind: "oauth"; readonly id: string; readonly secret: string };

export interface ConnectionOptions {
  readonly origin: HttpOrigin;
  readonly tls: TlsMaterial | null;
  readonly warehouseId: string;
  readonly signIn: SignIn;
  /** The catalog and the schema a name of fewer than three parts is looked up in. */
  readonly catalog: string | undefined;
  readonly schema: string | undefined;
  readonly workspaceId: string | undefined;
  /** Every form of the credential a server's text is searched for before it is quoted. */
  readonly secretForms: readonly string[];
}

/** What a header carries behind "Bearer ", and more than any credential of Databricks' has. */
const CREDENTIAL = /^[\x21-\x7e]{1,4096}$/;
/** Visible ASCII without the colon that ends a user name in Basic. */
const CLIENT_ID = /^[\x21-\x39\x3b-\x7e]{1,256}$/;
const NAME = /^[^\x00-\x1f\x7f]{1,255}$/;
const WORKSPACE_ID = /^\d{1,20}$/;

const TOKEN_MISSING = "Enter Token or client secret: a personal access token of the workspace. Nothing was sent.";
const SECRET_MISSING = "Enter Token or client secret: the client secret of the service principal. Nothing was sent.";
const CREDENTIAL_FORM =
  "Token or client secret holds white space or a character that is not ASCII: paste the text alone. Nothing was sent.";
const CLIENT_ID_MISSING = "Enter Client ID: the application ID of the service principal. Nothing was sent.";
const CLIENT_ID_FORM =
  "Client ID must be 1 to 256 printable ASCII characters without spaces or colons. Nothing was sent.";
const CLIENT_ID_UNUSED =
  "A personal access token takes no Client ID. Clear the field, or choose Service principal under Sign-in. Nothing was sent.";
const SIGN_IN = "Sign-in must be token, a personal access token, or oauth, a service principal. Nothing was sent.";
const CATALOG_FORM = "Catalog must be at most 255 characters without control characters. Nothing was sent.";
const SCHEMA_FORM = "Schema must be at most 255 characters without control characters. Nothing was sent.";
const SCHEMA_ALONE = "Schema needs a Catalog: Databricks looks a schema up in one. Nothing was sent.";
const WORKSPACE_ID_FORM =
  "Workspace ID must be a number of at most 20 digits: the one behind ?o= in the browser. Nothing was sent.";
const TWO_WORKSPACES =
  "Server hostname, Warehouse and Workspace ID name two different workspaces. Correct one of them. Nothing was sent.";
const SHARED =
  "All workspaces of an account share this address. Enter Workspace ID, the number behind ?o= in the browser, or use the workspace's own address. Nothing was sent.";

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** A field's text where it has the form, undefined where it is empty. */
function formed(value: unknown, form: RegExp, sentence: string): string | undefined {
  const given = text(value);
  if (given === "") return undefined;
  if (!form.test(given)) throw configError(sentence);
  return given;
}

function signInOf({ authMethod, user, password }: ConnectionFieldValues): SignIn {
  const method = text(authMethod) === "" ? "token" : text(authMethod);
  if (method !== "token" && method !== "oauth") throw configError(SIGN_IN);
  const id = text(user);
  if (method === "token" && id !== "") throw configError(CLIENT_ID_UNUSED);
  if (method === "oauth" && id === "") throw configError(CLIENT_ID_MISSING);
  if (method === "oauth" && !CLIENT_ID.test(id)) throw configError(CLIENT_ID_FORM);
  const credential = formed(password, CREDENTIAL, CREDENTIAL_FORM);
  if (credential === undefined) throw configError(method === "token" ? TOKEN_MISSING : SECRET_MISSING);
  return method === "token" ? { kind: "token", token: credential } : { kind: "oauth", id, secret: credential };
}

/** The one workspace the fields name, or undefined where none does. */
function workspaceOf(host: string, ids: readonly (string | undefined)[]): string | undefined {
  const [id, another] = new Set(ids.filter((each) => each !== undefined));
  if (another !== undefined) throw configError(TWO_WORKSPACES);
  if (id === undefined && isShared(host)) throw configError(SHARED);
  return id;
}

export function readConnectionOptions({ connection }: ConnectionInput): ConnectionOptions {
  const { host, workspaceId: inHost } = readWorkspaceHost(text(connection.host));
  const { id: warehouseId, workspaceId: inPath } = readWarehouse(text(connection.warehouse));
  const signIn = signInOf(connection);
  const typed = formed(connection.workspaceId, WORKSPACE_ID, WORKSPACE_ID_FORM);
  const workspaceId = workspaceOf(host, [typed, inHost, inPath]);
  const catalog = formed(connection.database, NAME, CATALOG_FORM);
  const schema = formed(connection.schema, NAME, SCHEMA_FORM);
  if (schema !== undefined && catalog === undefined) throw configError(SCHEMA_ALONE);
  return {
    origin: { scheme: "https", host, port: 443 },
    tls: { rejectUnauthorized: true, identity: host },
    warehouseId,
    signIn,
    catalog,
    schema,
    workspaceId,
    secretForms: secretForms(
      signIn.kind === "token" ? [signIn.token] : [signIn.secret, `${signIn.id}:${signIn.secret}`],
    ),
  };
}
