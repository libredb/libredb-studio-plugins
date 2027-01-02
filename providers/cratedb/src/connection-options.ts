/**
 * The connection's fields as the client dials them: the address, its TLS, the schema and the header the user signs in
 * with. Everything a connection is refused for is refused here, before a transport exists, and no refusal repeats a
 * value.
 *
 * Every rule about the host reads the address the connection is for: through an SSH tunnel the dialled host is this
 * machine, and the certificate is the far end's.
 */
import type { ConnectionFieldValues, TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { type HttpOrigin, httpOrigin, type TlsMaterial, validateHost } from "@libredb/provider-sdk/net";
import { configError } from "./errors";
import { plaintextRefused } from "./plaintext";
import { secretForms } from "./server-text";

const DEFAULT_PORT = 4200;

export interface ConnectionInput {
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings | undefined;
  readonly tunnelFarEnd?: TunnelFarEnd | undefined;
}

export interface ConnectionOptions {
  readonly origin: HttpOrigin;
  readonly tls: TlsMaterial | null;
  /** The name and the port the server knows itself by, where a tunnel's local end is dialled. */
  readonly authority?: TunnelFarEnd;
  /** The schema a name without one is looked up in, or undefined for the server's own. */
  readonly schema: string | undefined;
  /** The value of the Authorization header, or undefined where the connection signs in with nothing. */
  readonly authorization: string | undefined;
  /** Whether the connection proves who it is, by a password or by a client certificate. */
  readonly hasProof: boolean;
  /** Every form of the password a server's text is searched for before it is quoted. */
  readonly secretForms: readonly string[];
}

const NOT_SENT = "Nothing was sent.";
const USER_MISSING = `User is required with a password. ${NOT_SENT}`;
const USER_FORM = `User must not hold a colon, which ends the name in Basic sign-in, or a control character. ${NOT_SENT}`;
const SCHEMA_FORM = `Schema must be a name of ASCII letters, digits and signs, since it goes into a header of the request. Write another name in front of the table. ${NOT_SENT}`;
const TOO_LONG = `User and Password take up to 4,096 characters each. ${NOT_SENT}`;
const PLAINTEXT = `The password would cross the network without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, use an SSH tunnel, or tick Send the password without TLS. ${NOT_SENT}`;
const INVALID_SSL_MODE = "Invalid ssl.mode: expected disable, require, verify-system, verify-ca or verify-full";
const CLIENT_PAIR = "Invalid ssl.clientCert and ssl.clientKey: give both or neither";

const MAX_CREDENTIAL = 4_096;
/** Printable ASCII without what the server takes in no schema's name. */
const SCHEMA = /^(?![\x21-\x7e]*["#*,./<>?\\|])[\x21-\x7e]{1,255}$/;

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * The base64 of `user:password`, which Basic sign-in sends, or undefined for neither. A user alone is sent with an
 * empty password: a server may know it by its address or its certificate.
 */
function basicOf(user: string, password: string): string | undefined {
  if (user === "" && password === "") return undefined;
  if (user === "") throw configError(USER_MISSING);
  if (/[:\p{Cc}]/u.test(user)) throw configError(USER_FORM);
  if (user.length > MAX_CREDENTIAL || password.length > MAX_CREDENTIAL) throw configError(TOO_LONG);
  return Buffer.from(`${user}:${password}`, "utf8").toString("base64");
}

function schemaOf(name: string): string | undefined {
  if (name === "") return undefined;
  if (!SCHEMA.test(name)) throw configError(SCHEMA_FORM);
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

export function readConnectionOptions(input: ConnectionInput): ConnectionOptions {
  const { connection, tls: settings, tunnelFarEnd } = input;
  const password = text(connection.password);
  const basic = basicOf(text(connection.user), password);
  const schema = schemaOf(text(connection.database));
  const dialled = httpOrigin("http", connection.host, connection.port ?? DEFAULT_PORT, configError);
  const far =
    tunnelFarEnd === undefined ? dialled : { ...tunnelFarEnd, host: validateHost(tunnelFarEnd.host, configError) };
  // Without the root's dot, which names the same host and which a certificate does not write.
  const farEnd = { host: far.host.replace(/\.$/, ""), port: far.port };
  const tls = tlsMaterial(settings, farEnd.host);
  const tunnelled = tunnelFarEnd !== undefined;
  const consented = connection.allowInsecureAuth === true;
  if (password !== "" && plaintextRefused({ host: dialled.host, tls: tls !== null, tunnelled, consented })) {
    throw configError(PLAINTEXT);
  }
  return {
    origin: { ...dialled, scheme: tls === null ? "http" : "https" },
    tls,
    ...(tunnelled ? { authority: farEnd } : {}),
    schema,
    authorization: basic === undefined ? undefined : `Basic ${basic}`,
    hasProof: password !== "" || tls?.cert !== undefined,
    secretForms: secretForms(password === "" || basic === undefined ? [] : [password, basic]),
  };
}
