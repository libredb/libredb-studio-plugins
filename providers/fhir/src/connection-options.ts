/**
 * The connection's fields as the client dials them: the address with its base path, its TLS, and how it signs in.
 * Everything a connection is refused for is refused here, before a transport exists, and no refusal repeats a value.
 *
 * Every rule about the host reads the address the connection is for: through an SSH tunnel the dialled host is this
 * machine, and the certificate is the far end's.
 */
import type { ConnectionFieldValues, TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { type HttpOrigin, httpOrigin, type TlsMaterial, validateHost } from "@libredb/provider-sdk/net";
import { configError } from "./errors";
import { plaintextRefused } from "./plaintext";

const DEFAULT_PORT = 8080;

export interface ConnectionInput {
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings | undefined;
  readonly tunnelFarEnd?: TunnelFarEnd | undefined;
}

/** One server as it is dialled. */
export interface Endpoint {
  readonly origin: HttpOrigin;
  readonly tls: TlsMaterial | null;
  /** The name and the port it knows itself by, where a tunnel's local end is dialled. */
  readonly authority?: TunnelFarEnd;
}

/** Where the client of an OAuth2 sign-in asks for a token, and what it says there. */
export interface TokenAddress extends Endpoint {
  readonly path: string;
  /** The client's id and secret, as the Basic header sends them. */
  readonly authorization: string;
  readonly scope: string | undefined;
}

export type SignIn =
  | { readonly by: "nothing" }
  | { readonly by: "header"; readonly authorization: string }
  | { readonly by: "token"; readonly address: TokenAddress };

export interface ConnectionOptions extends Endpoint {
  /** The path in front of the kinds of record, without an end slash and empty for none. */
  readonly basePath: string;
  /** The address the connection is for, as a user would paste it, without an end slash. */
  readonly address: string;
  readonly signIn: SignIn;
  /** What is never shown: the password, the token or the secret, and the texts they are sent in. */
  readonly secrets: readonly string[];
}

const METHODS = ["none", "basic", "bearer", "oauth"] as const;
type Method = (typeof METHODS)[number];

/** Plain segments, each of characters a URL keeps as they are and none that names a directory above. */
const BASE_PATH = /^\/(?:(?!\.{1,2}(?:\/|$))[A-Za-z0-9._~-]+(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._~-]+)*\/?)?$/;
const TOKEN_URL =
  /^(https?):\/\/(\[[A-Fa-f0-9:.]{2,45}\]|[A-Za-z0-9.-]{1,253})(?::([0-9]{1,5}))?(\/[A-Za-z0-9._~/-]{0,1024})$/;
const SCOPES = /^[\x21\x23-\x5b\x5d-\x7e]+(?: [\x21\x23-\x5b\x5d-\x7e]+)*$/;
const BEARER = /^[A-Za-z0-9._~+/=-]{1,8000}$/;

const NOT_SENT = "Nothing was sent.";
const METHOD_FORM = `Sign-in is one of none, basic, bearer and oauth. ${NOT_SENT}`;
const NO_METHOD = `Choose how to sign in under Sign-in, or clear User and Password. ${NOT_SENT}`;
const USER_MISSING = `Enter User or client ID: this way to sign in needs it. ${NOT_SENT}`;
const SECRET_MISSING = `Enter Password, token or client secret: this way to sign in needs it. ${NOT_SENT}`;
const USER_FORM = `User or client ID must not hold a colon or a control character. ${NOT_SENT}`;
const SECRET_FORM = `Password, token or client secret must not hold a control character. ${NOT_SENT}`;
const BEARER_USER = `A bearer token takes no User. Clear the field, or choose User and password. ${NOT_SENT}`;
const BEARER_FORM = `A bearer token holds letters, digits and . _ ~ + / = - alone, without "Bearer" in front. ${NOT_SENT}`;
const PATH_MISSING = `Enter Base path: the path in front of the kinds of record, such as /fhir, or / for none. ${NOT_SENT}`;
const PATH_FORM = `Base path starts with / and is a plain path such as /fhir/R4, with no empty, . or .. segment and no space, %, ? or #. ${NOT_SENT}`;
const TOKEN_URL_MISSING = `Enter Token address: where the server gives tokens, its token_endpoint. ${NOT_SENT}`;
const TOKEN_URL_FORM = `Token address is one whole address such as https://example.com/oauth2/token, with no user, ? or #. ${NOT_SENT}`;
const TOKEN_ALONE = `Token address and Scopes belong to OAuth2 client credentials. Clear them, or choose it under Sign-in. ${NOT_SENT}`;
const SCOPE_FORM = `Scopes are words of printable ASCII, parted by one blank each, such as system/*.rs. ${NOT_SENT}`;
const PLAINTEXT = `The records would cross the network without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, use an SSH tunnel, or tick Connect without TLS. ${NOT_SENT}`;
const SECRET_PLAINTEXT = `The client secret would go to the token address without TLS. Write https://, or tick Connect without TLS. ${NOT_SENT}`;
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

/** A host as a certificate names it: without the brackets of an IPv6 literal. */
const identityOf = (host: string): string => host.replace(/^\[(.*)\]$/, "$1");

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
    identity: identityOf(host),
  };
}

function methodOf(value: unknown): Method {
  const method = text(value) === "" ? "none" : value;
  if (!(METHODS as readonly unknown[]).includes(method)) throw configError(METHOD_FORM);
  return method as Method;
}

const basicOf = (user: string, password: string): string =>
  Buffer.from(`${user}:${password}`, "utf8").toString("base64");

/** Refuses fields that do not belong together, and answers the user and the secret. */
function credentialOf(method: Method, connection: ConnectionFieldValues): readonly [user: string, secret: string] {
  const [user, secret] = [text(connection.user), text(connection.password)];
  if (method !== "oauth" && (text(connection.tokenUrl) !== "" || text(connection.oauthScope) !== "")) {
    throw configError(TOKEN_ALONE);
  }
  if (method === "none") {
    if (user !== "" || secret !== "") throw configError(NO_METHOD);
    return ["", ""];
  }
  if (method === "bearer" && user !== "") throw configError(BEARER_USER);
  if (method !== "bearer" && user === "") throw configError(USER_MISSING);
  if (secret === "") throw configError(SECRET_MISSING);
  if (/[:\p{Cc}]/u.test(user)) throw configError(USER_FORM);
  if (method === "bearer" && !BEARER.test(secret)) throw configError(BEARER_FORM);
  if (/\p{Cc}/u.test(secret)) throw configError(SECRET_FORM);
  return [user, secret];
}

interface Addressed {
  readonly endpoint: Endpoint;
  /** The address the connection is for, which is not what is dialled where there is a tunnel. */
  readonly farEnd: TunnelFarEnd;
  readonly settings: TlsSettings | undefined;
  readonly consented: boolean;
}

/** Where the token is asked for: over the connection's own way where it is the same address, and by itself otherwise. */
function tokenAddressOf(
  connection: ConnectionFieldValues,
  { endpoint, farEnd, settings, consented }: Addressed,
): Omit<TokenAddress, "authorization"> {
  const written = text(connection.tokenUrl);
  if (written === "") throw configError(TOKEN_URL_MISSING);
  const [, scheme, host, port, path] = TOKEN_URL.exec(written) ?? [];
  if (path === undefined) throw configError(TOKEN_URL_FORM);
  const scope = text(connection.oauthScope);
  if (scope !== "" && !SCOPES.test(scope)) throw configError(SCOPE_FORM);
  const asked = { path, scope: scope === "" ? undefined : scope };
  const secure = scheme === "https";
  const at = httpOrigin(secure ? "https" : "http", host, port ?? (secure ? 443 : 80), configError);
  const name = at.host.replace(/\.$/, "");
  const isOwn = secure === (endpoint.tls !== null) && name === farEnd.host && at.port === farEnd.port;
  if (isOwn) return { ...asked, ...endpoint };
  if (plaintextRefused({ host: at.host, tls: secure, tunnelled: false, consented }))
    throw configError(SECRET_PLAINTEXT);
  // The certificate of another host is always checked, and the client's own is for the connection's host alone.
  const checked = { rejectUnauthorized: true, ...pem("ca", settings?.caCert), identity: identityOf(name) };
  return { ...asked, origin: at, tls: secure ? checked : null };
}

export function readConnectionOptions(input: ConnectionInput): ConnectionOptions {
  const { connection, tls: settings, tunnelFarEnd } = input;
  const method = methodOf(connection.authMethod);
  const [user, secret] = credentialOf(method, connection);
  const path = text(connection.apiPath);
  if (path === "") throw configError(PATH_MISSING);
  if (!BASE_PATH.test(path)) throw configError(PATH_FORM);
  const basePath = path.replace(/\/$/, "");
  const dialled = httpOrigin("http", connection.host, connection.port ?? DEFAULT_PORT, configError);
  const far =
    tunnelFarEnd === undefined ? dialled : { ...tunnelFarEnd, host: validateHost(tunnelFarEnd.host, configError) };
  // Without the root's dot, which names the same host and which a certificate does not write.
  const farEnd = { host: far.host.replace(/\.$/, ""), port: far.port };
  const tls = tlsMaterial(settings, farEnd.host);
  const tunnelled = tunnelFarEnd !== undefined;
  const consented = connection.allowInsecureAuth === true;
  if (plaintextRefused({ host: dialled.host, tls: tls !== null, tunnelled, consented })) throw configError(PLAINTEXT);
  const origin = { ...dialled, scheme: tls === null ? ("http" as const) : ("https" as const) };
  const endpoint = { origin, tls, ...(tunnelled ? { authority: farEnd } : {}) };
  const common = { ...endpoint, basePath, address: `${origin.scheme}://${farEnd.host}:${farEnd.port}${basePath}` };

  switch (method) {
    case "none":
      return { ...common, signIn: { by: "nothing" }, secrets: [] };
    case "bearer":
      return { ...common, signIn: { by: "header", authorization: `Bearer ${secret}` }, secrets: [secret] };
    case "basic": {
      const basic = basicOf(user, secret);
      return { ...common, signIn: { by: "header", authorization: `Basic ${basic}` }, secrets: [secret, basic] };
    }
    case "oauth": {
      const address = tokenAddressOf(connection, { endpoint, farEnd, settings, consented });
      // Each is encoded as a form is first, as OAuth2 asks (RFC 6749, 2.3.1).
      const encoded = encodeURIComponent(secret);
      const basic = basicOf(encodeURIComponent(user), encoded);
      const signIn = { by: "token", address: { ...address, authorization: `Basic ${basic}` } } as const;
      return { ...common, signIn, secrets: [secret, encoded, basic] };
    }
  }
}
