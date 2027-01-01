/**
 * The connection's fields as the client dials them: the address, its TLS, the path of the query endpoint with what
 * goes into the form beside a query, and the header the connection signs in with. Everything a connection is refused
 * for is refused here, before a transport exists, and no refusal repeats a value.
 *
 * Every rule about the host reads the address the connection is for: through an SSH tunnel the dialled host is this
 * machine, and the certificate is the far end's.
 */
import type { ConnectionFieldValues, TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { type HttpOrigin, httpOrigin, type TlsMaterial, validateHost } from "@libredb/provider-sdk/net";
import { configError } from "./errors";
import { plaintextRefused } from "./plaintext";
import { secretForms } from "./server-text";

const DEFAULT_PORT = 3030;

export interface ConnectionInput {
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings | undefined;
  readonly tunnelFarEnd?: TunnelFarEnd | undefined;
}

export interface ConnectionOptions {
  readonly origin: HttpOrigin;
  readonly tls: TlsMaterial | null;
  /** The path of the query endpoint, as it was written. */
  readonly path: string;
  /** What stood behind it, `timeout` and `infer`, which goes out in the form beside each query. */
  readonly parameters: Readonly<Record<string, string>>;
  /** The value of the Authorization header, or undefined where the connection signs in with nothing. */
  readonly authorization: string | undefined;
  /** Every form of the password a server's text is searched for before it is quoted. */
  readonly secretForms: readonly string[];
}

/**
 * Plain segments, each of characters a URL keeps as they are and none that names a directory above, and behind them the
 * parameters every server takes in the form. An endpoint reads others too, some of which have it fetch a graph.
 */
const QUERY_PATH =
  /^(\/(?:(?!\.{1,2}(?:\/|\?|$))[A-Za-z0-9._~-]+(?:\/(?!\.{1,2}(?:\/|\?|$))[A-Za-z0-9._~-]+)*\/?)?)(?:\?((?:timeout=[0-9]{1,9}(?:ms|s)?|infer=(?:true|false))(?:&(?:timeout=[0-9]{1,9}(?:ms|s)?|infer=(?:true|false)))?))?$/;

/** The characters of a bearer token. */
const BEARER = /^[A-Za-z0-9._~+/=-]+$/;

const PASSWORD_MISSING = "Password is required with a user name. Nothing was sent.";
const USER_FORM =
  "User must not hold a colon, which ends the name in Basic sign-in, or a control character. Nothing was sent.";
const TOKEN_FORM =
  "Password or token holds a character a bearer token cannot carry: write User too, or paste the token alone. Nothing was sent.";
const PATH_MISSING = "Query path is required: the path of the query endpoint, such as /ds/query. Nothing was sent.";
const PATH_FORM =
  "Query path starts with / and is a plain path such as /ds/query, with no empty, . or .. segment, no space, % or #. Behind a ? it takes timeout= and infer=, each once. Nothing was sent.";
const PLAINTEXT =
  "The password or token would cross the network without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, use an SSH tunnel, or tick Send the password without TLS. Nothing was sent.";
const INVALID_SSL_MODE = "Invalid ssl.mode: expected disable, require, verify-system, verify-ca or verify-full";
const CLIENT_PAIR = "Invalid ssl.clientCert and ssl.clientKey: give both or neither";

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

interface SignIn {
  readonly authorization: string;
  /** The password or token, and the base64 form Basic sign-in sends. */
  readonly secrets: readonly string[];
}

/** The header a user name and a password, or a token alone, sign in with; undefined for neither. */
function signInOf(user: string, password: string): SignIn | undefined {
  if (user === "") {
    if (password === "") return undefined;
    if (!BEARER.test(password)) throw configError(TOKEN_FORM);
    return { authorization: `Bearer ${password}`, secrets: [password] };
  }
  if (password === "") throw configError(PASSWORD_MISSING);
  if (/[:\p{Cc}]/u.test(user)) throw configError(USER_FORM);
  const basic = Buffer.from(`${user}:${password}`, "utf8").toString("base64");
  return { authorization: `Basic ${basic}`, secrets: [password, basic] };
}

/** The path of the query endpoint and its parameters, each named once. */
function endpointOf(written: string): Pick<ConnectionOptions, "path" | "parameters"> {
  if (written === "") throw configError(PATH_MISSING);
  const [, path, behind = ""] = QUERY_PATH.exec(written) ?? [];
  if (path === undefined) throw configError(PATH_FORM);
  const pairs = [...new URLSearchParams(behind)];
  const parameters = Object.fromEntries(pairs);
  if (Object.keys(parameters).length < pairs.length) throw configError(PATH_FORM);
  return { path, parameters };
}

/** Whether each SSL mode checks the server's certificate, null for no TLS: Studio's rule for a mode. */
const VERIFY_BY_MODE: Readonly<Record<string, boolean | null>> = Object.freeze({
  disable: null,
  require: false,
  "verify-system": true,
  "verify-ca": true,
  "verify-full": true,
});

/** A PEM field as bytes; an empty field is left out, because a cleared form field is no certificate. */
function pem(name: "ca" | "cert" | "key", value: string | undefined): Partial<TlsMaterial> {
  return value === undefined || value === "" ? {} : { [name]: Buffer.from(value, "utf8") };
}

/** The TLS an SSL mode yields, checked against `identity`, or null for none. */
function tlsMaterial(settings: TlsSettings | undefined, identity: string): TlsMaterial | null {
  if (settings === undefined) return null;
  const verify = Object.hasOwn(VERIFY_BY_MODE, settings.mode) ? VERIFY_BY_MODE[settings.mode] : undefined;
  if (verify === undefined) throw configError(INVALID_SSL_MODE);
  if (verify === null) return null;
  const pair = { ...pem("cert", settings.clientCert), ...pem("key", settings.clientKey) };
  if (Object.keys(pair).length === 1) throw configError(CLIENT_PAIR);
  return {
    rejectUnauthorized: settings.rejectUnauthorized ?? verify,
    ...pem("ca", settings.caCert),
    ...pair,
    // An IPv6 literal without its brackets, since a certificate writes none.
    identity: identity.replace(/^\[(.*)\]$/, "$1"),
  };
}

export function readConnectionOptions(input: ConnectionInput): ConnectionOptions {
  const { connection, tls: settings, tunnelFarEnd } = input;
  const signIn = signInOf(text(connection.user), text(connection.password));
  const endpoint = endpointOf(text(connection.apiPath));
  const dialled = httpOrigin("http", connection.host, connection.port ?? DEFAULT_PORT, configError);
  // Without the root's dot, which names the same host and which a certificate does not write.
  const farEnd = (tunnelFarEnd === undefined ? dialled.host : validateHost(tunnelFarEnd.host, configError)).replace(
    /\.$/,
    "",
  );
  const tls = tlsMaterial(settings, farEnd);
  const tunnelled = tunnelFarEnd !== undefined;
  const consented = connection.allowInsecureAuth === true;
  if (signIn !== undefined && plaintextRefused({ host: dialled.host, tls: tls !== null, tunnelled, consented })) {
    throw configError(PLAINTEXT);
  }
  return {
    origin: { ...dialled, scheme: tls === null ? "http" : "https" },
    tls,
    ...endpoint,
    authorization: signIn?.authorization,
    secretForms: secretForms(signIn?.secrets ?? []),
  };
}
