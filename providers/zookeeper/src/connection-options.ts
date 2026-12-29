/**
 * The connection's fields as the client dials them: the address, its TLS and the sign-in. Everything a connection is
 * refused for is refused here, before a socket exists, and no refusal repeats a value.
 *
 * Every rule about the host reads the address the connection is for: through an SSH tunnel the dialled host is this
 * machine, and the certificate is the far end's.
 */
import { createHash } from "node:crypto";
import type { ConnectionFieldValues, TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { type TlsMaterial, validateHost, validatePort } from "@libredb/provider-sdk/net";
import { configError } from "./errors";
import { plaintextRefused } from "./plaintext";
import { secretForms } from "./server-text";

const DEFAULT_PORT = 2181;

export interface ConnectionInput {
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings | undefined;
  readonly tunnelFarEnd?: TunnelFarEnd | undefined;
}

export interface SignIn {
  readonly mechanism: "digest" | "sasl";
  readonly user: string;
  readonly password: string;
}

export interface ConnectionOptions {
  /** The host a socket dials, an IPv6 literal without brackets. */
  readonly host: string;
  readonly port: number;
  /** "{host}:{port}", IPv6 in brackets. */
  readonly display: string;
  readonly tls: TlsMaterial | null;
  readonly signIn: SignIn | undefined;
  /** Every form of the sign-in's secrets a server's text is searched for before it is quoted. */
  readonly secretForms: readonly string[];
}

/** The most bytes of a user or a password. */
const MAX_SIGN_IN = 1_024;
const CONTROL = /\p{Cc}/u;

const ONE_SERVER =
  "Host takes one server and not a list. Give the address of one member of the ensemble. Nothing was sent.";
const NO_PATH = "Host takes no path. Write the whole path of a node in the command. Nothing was sent.";
const NEEDS_USER = "Password needs a User. Nothing was sent.";
const NEEDS_PASSWORD = "User needs a Password. Nothing was sent.";
const NO_COLON = "A User of Digest holds no colon. Nothing was sent.";
const SIGN_IN_FORM = "Sign-in is digest or sasl. Nothing was sent.";
const PLAINTEXT =
  "The sign-in would cross the network without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, use an SSH tunnel, or tick Sign in without TLS. Nothing was sent.";
const INVALID_SSL_MODE = "Invalid ssl.mode: expected disable, require, verify-system, verify-ca or verify-full";
const CLIENT_PAIR = "Invalid ssl.clientCert and ssl.clientKey: give both or neither";

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function hostOf(value: unknown): string {
  const written = text(value);
  if (written.includes(",")) throw configError(ONE_SERVER);
  if (written.includes("/") && !written.includes("://")) throw configError(NO_PATH);
  return validateHost(value, configError);
}

function checked(label: string, value: string): string {
  if (CONTROL.test(value)) throw configError(`${label} holds a control character. Nothing was sent.`);
  if (Buffer.byteLength(value, "utf8") > MAX_SIGN_IN) {
    throw configError(`${label} takes at most 1,024 bytes. Nothing was sent.`);
  }
  return value;
}

function mechanismOf(value: unknown): SignIn["mechanism"] {
  const word = text(value);
  if (word === "" || word === "digest") return "digest";
  if (word === "sasl") return "sasl";
  throw configError(SIGN_IN_FORM);
}

function signInOf(connection: ConnectionFieldValues): SignIn | undefined {
  const mechanism = mechanismOf(connection.signIn);
  const user = checked("User", text(connection.user));
  const password = checked("Password", text(connection.password));
  if (user === "" && password === "") return undefined;
  if (user === "") throw configError(NEEDS_USER);
  if (password === "") throw configError(NEEDS_PASSWORD);
  // The server takes what stands before the first colon as the user.
  if (mechanism === "digest" && user.includes(":")) throw configError(NO_COLON);
  return { mechanism, user, password };
}

function secretsOf(signIn: SignIn | undefined): readonly string[] {
  if (signIn === undefined) return [];
  const both = `${signIn.user}:${signIn.password}`;
  // ZooKeeper's digest scheme names a user by this hash. It is computed only to keep it out of messages, and nothing is
  // stored with it.
  const hash = createHash("sha1").update(both, "utf8").digest("base64");
  return [signIn.password, both, hash];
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
    identity,
  };
}

const unbracketed = (host: string): string => host.replace(/^\[(.*)\]$/, "$1");

export function readConnectionOptions(input: ConnectionInput): ConnectionOptions {
  const { connection, tls: settings, tunnelFarEnd } = input;
  const port = validatePort(connection.port ?? DEFAULT_PORT, configError);
  const host = hostOf(connection.host);
  // Without the root's dot, which names the same host and which a certificate does not write.
  const farEnd = (tunnelFarEnd === undefined ? host : validateHost(tunnelFarEnd.host, configError)).replace(/\.$/, "");
  const tls = tlsMaterial(settings, unbracketed(farEnd));
  const signIn = signInOf(connection);
  const tunnelled = tunnelFarEnd !== undefined;
  const consented = connection.allowInsecureAuth === true;
  if (signIn !== undefined && plaintextRefused({ host, tls: tls !== null, tunnelled, consented })) {
    throw configError(PLAINTEXT);
  }
  return {
    host: unbracketed(host),
    port,
    display: `${host}:${port}`,
    tls,
    signIn,
    secretForms: secretForms(secretsOf(signIn)),
  };
}
