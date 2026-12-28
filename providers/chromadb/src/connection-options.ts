/**
 * The connection's fields as the client dials them: the address, its TLS, the tenant and the database the connection
 * works in and the header it signs in with. Everything a connection is refused for is refused here, before a transport
 * exists, and no refusal repeats a value.
 *
 * Every rule about the host reads the address the connection is for: through an SSH tunnel the dialled host is this
 * machine, and the certificate is the far end's.
 */
import type { ConnectionFieldValues, TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { type HttpOrigin, httpOrigin, type TlsMaterial, validateHost } from "@libredb/provider-sdk/net";
import { configError } from "./errors";
import { plaintextRefused } from "./plaintext";
import { refusesName } from "./routes";
import { secretForms } from "./server-text";

const DEFAULT_PORT = 8000;
const DEFAULT_TENANT = "default_tenant";

export interface ConnectionInput {
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings | undefined;
  readonly tunnelFarEnd?: TunnelFarEnd | undefined;
}

/** A key goes in the header Chroma's own API names, a user name and a password in the one a gateway reads. */
export interface SignIn {
  readonly header: "x-chroma-token" | "authorization";
  readonly value: string;
}

export interface ConnectionOptions {
  readonly origin: HttpOrigin;
  readonly tls: TlsMaterial | null;
  readonly tenant: string;
  /** The one database of the connection, or undefined for all of the tenant. */
  readonly database: string | undefined;
  /** The header the connection signs in with, or undefined where it signs in with nothing. */
  readonly signIn: SignIn | undefined;
  /** The key or the password, or an empty text. */
  readonly password: string;
  /** Every form of the key or the password a server's text is searched for before it is quoted. */
  readonly secretForms: readonly string[];
}

const PASSWORD_MISSING = "Password is required with a user name. Nothing was sent.";
const USER_FORM =
  "User must not hold a colon, which ends the name in Basic sign-in, or a control character. Nothing was sent.";
const KEY_FORM = "API key must hold plain characters only, since it is sent as a header. Nothing was sent.";
const PLAINTEXT =
  "The password would cross the network without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, use an SSH tunnel, or tick Send the password without TLS. Nothing was sent.";
const INVALID_SSL_MODE = "Invalid ssl.mode: expected disable, require, verify-system, verify-ca or verify-full";
const CLIENT_PAIR = "Invalid ssl.clientCert and ssl.clientKey: give both or neither";

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The header a user name and a password, or a key alone, are sent in, or undefined for neither. */
function signInOf(user: string, password: string): SignIn | undefined {
  if (user === "" && password === "") return undefined;
  if (password === "") throw configError(PASSWORD_MISSING);
  if (user === "") {
    if (!/^[\x20-\x7e]+$/.test(password)) throw configError(KEY_FORM);
    return { header: "x-chroma-token", value: password };
  }
  if (/[:\p{Cc}]/u.test(user)) throw configError(USER_FORM);
  return { header: "authorization", value: `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}` };
}

/** The name in a field, or undefined for an empty one. */
function nameOf(what: "Tenant" | "Database", value: unknown): string | undefined {
  const name = text(value);
  if (name === "") return undefined;
  const refused = refusesName(what, name);
  if (refused !== undefined) throw configError(refused);
  return name;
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
  const signIn = signInOf(text(connection.user), password);
  const dialled = httpOrigin("http", connection.host, connection.port ?? DEFAULT_PORT, configError);
  const tenant = nameOf("Tenant", connection.tenant) ?? DEFAULT_TENANT;
  const database = nameOf("Database", connection.database);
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
    tenant,
    database,
    signIn,
    password,
    secretForms: secretForms(signIn === undefined ? [] : [password, signIn.value.replace(/^Basic /, "")]),
  };
}
