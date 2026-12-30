/**
 * The connection's fields as the package dials them: the address, its TLS, the sign-in and the schema a table name
 * without one is looked for in. Everything a connection is refused for is refused here, before a socket exists, and no
 * refusal repeats a value.
 *
 * Every rule about the host reads the address the connection is for: through an SSH tunnel the dialled host is this
 * machine, and the certificate is the far end's.
 */
import type { ConnectionFieldValues, TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { httpOrigin, type TlsMaterial, validateHost } from "@libredb/provider-sdk/net";
import { configError } from "./errors";
import { plaintextRefused } from "./plaintext";
import { secretForms } from "./server-text";

const DEFAULT_PORT = 10_800;

export interface ConnectionInput {
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings | undefined;
  readonly tunnelFarEnd?: TunnelFarEnd | undefined;
}

/** Where a socket is dialled. */
export interface Endpoint {
  /** The host as a socket takes it: an IPv6 literal without its brackets. */
  readonly host: string;
  readonly port: number;
  /** The address as a URL writes it, `host:port`. */
  readonly display: string;
  readonly tls: TlsMaterial | null;
}

export interface ConnectionOptions {
  readonly endpoint: Endpoint;
  /** The user and the password, both there or neither. */
  readonly signIn: SignIn | undefined;
  /** The schema a table name without one is looked for in; PUBLIC where there is none. */
  readonly schema: string | undefined;
  /** Every form of the password a server's text is searched for before it is quoted. */
  readonly secretForms: readonly string[];
}

export interface SignIn {
  readonly user: string;
  readonly password: string;
}

const SIGN_IN_PAIR = "User and Password go together: fill in both, or leave both empty. Nothing was sent.";
const USER_FORM = "User must not hold a control character. Nothing was sent.";
const SCHEMA_FORM = "Schema is a name of 1 to 255 characters without a control character. Nothing was sent.";
const PLAINTEXT =
  "The password would cross the network without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, use an SSH tunnel, or tick Send the password without TLS. Nothing was sent.";
const INVALID_SSL_MODE = "Invalid ssl.mode: expected disable, require, verify-system, verify-ca or verify-full";
const CLIENT_PAIR = "Invalid ssl.clientCert and ssl.clientKey: give both or neither";

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function schemaOf(value: unknown): string | undefined {
  const name = text(value);
  if (name === "") return undefined;
  if (name.length > 255 || /\p{Cc}/u.test(name)) throw configError(SCHEMA_FORM);
  return name;
}

function signInOf(connection: ConnectionFieldValues): SignIn | undefined {
  const [user, password] = [text(connection.user), text(connection.password)];
  if (user === "" && password === "") return undefined;
  if (user === "" || password === "") throw configError(SIGN_IN_PAIR);
  if (/\p{Cc}/u.test(user)) throw configError(USER_FORM);
  return { user, password };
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
  const signIn = signInOf(connection);
  const dialled = httpOrigin("http", connection.host, connection.port ?? DEFAULT_PORT, configError);
  const schema = schemaOf(connection.database);
  // Without the root's dot, which names the same host and which a certificate does not write.
  const farEnd = (tunnelFarEnd === undefined ? dialled.host : validateHost(tunnelFarEnd.host, configError)).replace(
    /\.$/,
    "",
  );
  const tls = tlsMaterial(settings, farEnd);
  const facts = {
    host: dialled.host,
    tls: tls !== null,
    tunnelled: tunnelFarEnd !== undefined,
    consented: connection.allowInsecureAuth === true,
    hasPassword: signIn !== undefined,
  };
  if (plaintextRefused(facts)) throw configError(PLAINTEXT);
  const password = signIn?.password ?? "";
  return {
    endpoint: {
      host: dialled.host.replace(/^\[(.*)\]$/, "$1"),
      port: dialled.port,
      display: `${dialled.host}:${dialled.port}`,
      tls,
    },
    signIn,
    schema,
    secretForms: password === "" ? [] : [...secretForms([password]), JSON.stringify(password).slice(1, -1)],
  };
}
