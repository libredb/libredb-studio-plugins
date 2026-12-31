/**
 * The connection's fields as the client dials them: the address, its TLS and the header the user signs in with.
 * Everything a connection is refused for is refused here, before a transport exists, and no refusal repeats a value.
 *
 * Every rule about the host reads the address the connection is for: through an SSH tunnel the dialled host is this
 * machine, and the certificate is the far end's.
 */
import type { ConnectionFieldValues, TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { type HttpOrigin, httpOrigin, type TlsMaterial, validateHost } from "@libredb/provider-sdk/net";
import { configError } from "./errors";
import { plaintextRefused } from "./plaintext";
import { secretForms } from "./server-text";

const DEFAULT_PORT = 52_773;
const DEFAULT_PATH = "/api/atelier";
const DEFAULT_NAMESPACE = "USER";

/** Plain segments, each of characters a URL keeps as they are, and none that names a directory above. */
const PATH_PREFIX = /^(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._~-]+)+\/?$/;
/** A name the server takes for a namespace, in capital letters. */
const NAMESPACE = /^%?[\p{L}\p{N}_-]{1,255}$/u;

export interface ConnectionInput {
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings | undefined;
  readonly tunnelFarEnd?: TunnelFarEnd | undefined;
}

export interface ConnectionOptions {
  readonly origin: HttpOrigin;
  readonly tls: TlsMaterial | null;
  /** The path of the API without a slash at its end. */
  readonly path: string;
  readonly namespace: string;
  /** The value of the Authorization header. */
  readonly authorization: string;
  /** Every form of the password a server's text is searched for before it is quoted. */
  readonly secretForms: readonly string[];
}

const USER_MISSING = "User is required. Nothing was sent.";
const PASSWORD_MISSING = "Password is required. Nothing was sent.";
const USER_FORM =
  "User must not hold a colon, which ends the name in Basic sign-in, or a control character. Nothing was sent.";
const PATH_FORM =
  "Path prefix starts with / and takes a plain path such as /api/atelier: no empty, . or .. segment, no space, %, ? or #. Nothing was sent.";
const NAMESPACE_FORM =
  "Namespace is a name such as USER: letters, digits, - and _, and a % in front where it has one. Nothing was sent.";
const PLAINTEXT =
  "The password would cross the network without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, use an SSH tunnel, or tick Send the password without TLS. Nothing was sent.";
const INVALID_SSL_MODE = "Invalid ssl.mode: expected disable, require, verify-system, verify-ca or verify-full";
const CLIENT_PAIR = "Invalid ssl.clientCert and ssl.clientKey: give both or neither";

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The base64 of `user:password`, which Basic sign-in sends. */
function basicOf(user: string, password: string): string {
  if (user === "") throw configError(USER_MISSING);
  if (password === "") throw configError(PASSWORD_MISSING);
  if (/[:\p{Cc}]/u.test(user)) throw configError(USER_FORM);
  return Buffer.from(`${user}:${password}`, "utf8").toString("base64");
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
  const password = text(connection.password);
  const basic = basicOf(text(connection.user), password);
  const prefix = text(connection.apiPath) || DEFAULT_PATH;
  if (!PATH_PREFIX.test(prefix)) throw configError(PATH_FORM);
  const namespace = (text(connection.database).trim() || DEFAULT_NAMESPACE).toUpperCase();
  if (!NAMESPACE.test(namespace)) throw configError(NAMESPACE_FORM);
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
    path: prefix.replace(/\/$/, ""),
    namespace,
    authorization: `Basic ${basic}`,
    secretForms: secretForms([password, basic]),
  };
}
