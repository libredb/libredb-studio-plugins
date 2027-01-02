/**
 * The connection's fields as the client dials them: the address with what stands before its paths, its TLS, and how it
 * signs in. Everything a connection is refused for is refused here, before a transport exists, and no refusal repeats a
 * value.
 *
 * Every rule about the host reads the address the connection is for: through an SSH tunnel the dialled host is this
 * machine, and the certificate is the far end's.
 */
import type { ConnectionFieldValues, TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { type HttpOrigin, httpOrigin, type TlsMaterial, validateHost } from "@libredb/provider-sdk/net";
import { configError } from "./errors";
import { plaintextRefused } from "./plaintext";
import { DGRAPH_ROUTES } from "./routes";

const DEFAULT_PORT = 8080;

export interface ConnectionInput {
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings | undefined;
  readonly tunnelFarEnd?: TunnelFarEnd | undefined;
}

export type SignIn =
  | { readonly by: "nothing" }
  | { readonly by: "token"; readonly token: string }
  | { readonly by: "user"; readonly user: string; readonly password: string; readonly namespace: number };

export interface ConnectionOptions {
  readonly origin: HttpOrigin;
  readonly tls: TlsMaterial | null;
  /** The name and the port the server knows itself by, where a tunnel's local end is dialled. */
  readonly authority?: TunnelFarEnd;
  /** What stands before /query in the address, without an end slash and empty for nothing. */
  readonly basePath: string;
  readonly signIn: SignIn;
}

/** Plain segments, each of characters a URL keeps as they are and none that names a directory above. */
const PATH_PREFIX = /^(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._~-]+)+\/?$/;
/** At most 9 digits, since Dgraph takes a number of 32 bits. */
const NAMESPACE = /^(?:0|[1-9][0-9]{0,8})$/;
/** What a header may hold. */
const TOKEN = /^[\x21-\x7e]{1,8192}$/;
const MAX_CREDENTIAL = 4_096;

const NOT_SENT = "Nothing was sent.";
const PATH_FORM = `Path prefix starts with / and takes a plain path such as /graph: no empty, . or .. segment, no space, %, ? or #. ${NOT_SENT}`;
const HOLDS_QUERY = `Path prefix takes what stands before /query: leave that part out. ${NOT_SENT}`;
const HOLDS_MUTATE = "Path prefix may not hold /mutate, the address Dgraph is written to by. Nothing was sent.";
const NAMESPACE_FORM = `Namespace is a whole number of at most 9 digits, such as 0. ${NOT_SENT}`;
const NEEDS_PASSWORD = `User needs a Password. ${NOT_SENT}`;
const NAMESPACE_ALONE = `Namespace belongs to a User: enter one, or clear it. ${NOT_SENT}`;
const TOKEN_FORM = `A token takes up to 8,192 printable characters without a blank. To sign in as a user, enter User too. ${NOT_SENT}`;
const TOO_LONG = `User and Password take up to 4,096 characters each. ${NOT_SENT}`;
const PLAINTEXT = `The sign-in would cross the network without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, use an SSH tunnel, or tick Sign in without TLS. ${NOT_SENT}`;
const INVALID_SSL_MODE = "Invalid ssl.mode: expected disable, require, verify-system, verify-ca or verify-full";
const CLIENT_PAIR = "Invalid ssl.clientCert and ssl.clientKey: give both or neither";

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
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

/** The TLS an SSL mode yields, checked against `host`, or null for none. */
function tlsMaterial(settings: TlsSettings | undefined, host: string): TlsMaterial | null {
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
    identity: host.replace(/^\[(.*)\]$/, "$1"),
  };
}

function signInOf(connection: ConnectionFieldValues): SignIn {
  const [user, password, namespace] = [text(connection.user), text(connection.password), text(connection.tenant)];
  if (namespace !== "" && !NAMESPACE.test(namespace)) throw configError(NAMESPACE_FORM);
  if (user === "") {
    if (namespace !== "") throw configError(NAMESPACE_ALONE);
    if (password === "") return { by: "nothing" };
    if (!TOKEN.test(password)) throw configError(TOKEN_FORM);
    return { by: "token", token: password };
  }
  if (password === "") throw configError(NEEDS_PASSWORD);
  if (user.length > MAX_CREDENTIAL || password.length > MAX_CREDENTIAL) throw configError(TOO_LONG);
  return { by: "user", user, password, namespace: Number(namespace) };
}

function basePathOf(prefix: string): string {
  if (prefix === "") return "";
  if (!PATH_PREFIX.test(prefix)) throw configError(PATH_FORM);
  const path = prefix.replace(/\/$/, "");
  if (path.endsWith(DGRAPH_ROUTES.query.path)) throw configError(HOLDS_QUERY);
  // Dgraph takes every address below it as the one that writes.
  if (path.split("/").includes("mutate")) throw configError(HOLDS_MUTATE);
  return path;
}

export function readConnectionOptions(input: ConnectionInput): ConnectionOptions {
  const { connection, tls: settings, tunnelFarEnd } = input;
  const signIn = signInOf(connection);
  const basePath = basePathOf(text(connection.apiPath));
  const dialled = httpOrigin("http", connection.host, connection.port ?? DEFAULT_PORT, configError);
  const far =
    tunnelFarEnd === undefined ? dialled : { ...tunnelFarEnd, host: validateHost(tunnelFarEnd.host, configError) };
  // Without the root's dot, which names the same host and which a certificate does not write.
  const farEnd = { host: far.host.replace(/\.$/, ""), port: far.port };
  const tls = tlsMaterial(settings, farEnd.host);
  const tunnelled = tunnelFarEnd !== undefined;
  const consented = connection.allowInsecureAuth === true;
  if (signIn.by !== "nothing" && plaintextRefused({ host: dialled.host, tls: tls !== null, tunnelled, consented })) {
    throw configError(PLAINTEXT);
  }
  const origin = { ...dialled, scheme: tls === null ? ("http" as const) : ("https" as const) };
  return { origin, tls, ...(tunnelled ? { authority: farEnd } : {}), basePath, signIn };
}
