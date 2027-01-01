/**
 * The connection's fields as the client dials them: the address, its TLS, the path in front of the API and the
 * header the connection signs in with. Everything a connection is refused for is refused here, before a transport
 * exists, and no refusal repeats a value.
 *
 * Every rule about the host reads the address the connection is for: through an SSH tunnel the dialled host is this
 * machine, and the certificate is the far end's.
 */
import type { ConnectionFieldValues, TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { type HttpOrigin, httpOrigin, type TlsMaterial, validateHost } from "@libredb/provider-sdk/net";
import { configError } from "./errors";
import { plaintextRefused } from "./plaintext";
import { API_PATH } from "./routes";
import { secretForms } from "./server-text";

const DEFAULT_PORT = 9000;

export interface ConnectionInput {
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings | undefined;
  readonly tunnelFarEnd?: TunnelFarEnd | undefined;
}

export interface ConnectionOptions {
  readonly origin: HttpOrigin;
  readonly tls: TlsMaterial | null;
  /** What stands before the API's own path, without a slash at its end; empty for nothing. */
  readonly basePath: string;
  /** The value of the Authorization header. */
  readonly authorization: string;
  /** Every form of the password a server's text is searched for before it is quoted. */
  readonly secretForms: readonly string[];
  /** The forms of it an answer with rows is searched for, and not shown where it holds one. */
  readonly withheld: readonly string[];
}

/** Plain segments, each of characters a URL keeps as they are, and none that names a directory above. */
const PATH_PREFIX = /^(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._~-]+)+\/?$/;

/** What the server takes for the password where the user is an access token. */
const TOKEN_PASSWORD = "token";

const SIGN_IN_MISSING =
  "Graylog needs a user and a password, or a token in Password or token with User left empty. Nothing was sent.";
const USER_FORM =
  "User must not hold a colon, which ends the name in Basic sign-in, or a control character. Nothing was sent.";
const PATH_FORM =
  "Path prefix starts with / and takes a plain path such as /logs: no empty, . or .. segment, no space, %, ? or #. Nothing was sent.";
const HOLDS_API_PATH = `Path prefix takes what stands before ${API_PATH}: leave that part out. Nothing was sent.`;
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
  readonly withheld: readonly string[];
}

/** The shortest password looked for in the rows of an answer: a message of a log may well hold a shorter word. */
const MIN_WITHHELD = 12;

/** `text` as JSON writes it inside a text. */
const quoted = (text: string): string => JSON.stringify(text).slice(1, -1);

/** The header a user name and a password, or an access token alone, sign in with. */
function signInOf(user: string, password: string): SignIn {
  if (password === "") throw configError(SIGN_IN_MISSING);
  if (/[:\p{Cc}]/u.test(user)) throw configError(USER_FORM);
  const pair = user === "" ? `${password}:${TOKEN_PASSWORD}` : `${user}:${password}`;
  const basic = Buffer.from(pair, "utf8").toString("base64");
  // As it is, as a text of the answer holds it, and as a text that is JSON itself does: a field may hold one.
  const forms = [basic, ...(password.length < MIN_WITHHELD ? [] : [password])].flatMap((secret) => [
    secret,
    quoted(secret),
    quoted(quoted(secret)),
  ]);
  return { authorization: `Basic ${basic}`, secrets: [password, basic], withheld: [...new Set(forms)] };
}

/** The prefix without a slash at its end. */
function basePathOf(prefix: string): string {
  if (prefix === "") return "";
  if (!PATH_PREFIX.test(prefix)) throw configError(PATH_FORM);
  const path = prefix.replace(/\/$/, "");
  if (path.endsWith(API_PATH)) throw configError(HOLDS_API_PATH);
  return path;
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
  const basePath = basePathOf(text(connection.apiPath));
  const dialled = httpOrigin("http", connection.host, connection.port ?? DEFAULT_PORT, configError);
  // Without the root's dot, which names the same host and which a certificate does not write.
  const farEnd = (tunnelFarEnd === undefined ? dialled.host : validateHost(tunnelFarEnd.host, configError)).replace(
    /\.$/,
    "",
  );
  const tls = tlsMaterial(settings, farEnd);
  const tunnelled = tunnelFarEnd !== undefined;
  const consented = connection.allowInsecureAuth === true;
  if (plaintextRefused({ host: dialled.host, tls: tls !== null, tunnelled, consented })) {
    throw configError(PLAINTEXT);
  }
  return {
    origin: { ...dialled, scheme: tls === null ? "http" : "https" },
    tls,
    basePath,
    authorization: signIn.authorization,
    secretForms: secretForms(signIn.secrets),
    withheld: signIn.withheld,
  };
}
