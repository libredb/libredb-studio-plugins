/**
 * The connection's fields as the client dials them: the address, its TLS, the sign-in and where names are looked up.
 * Everything a connection is refused for is refused here, before a transport exists, and no refusal repeats a value.
 *
 * Every rule about the host reads the address the connection is for: through an SSH tunnel the dialled host is this
 * machine, and the certificate is the far end's.
 */
import type { ConnectionFieldValues, TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import {
  type HttpOrigin,
  httpOrigin,
  type TlsMaterial,
  type TransportAuthority,
  validateHost,
} from "@libredb/provider-sdk/net";
import { configError } from "./errors";
import { MAX_PARTS, namesOf } from "./names";
import { plaintextRefused } from "./plaintext";
import { secretForms } from "./server-text";

const DEFAULT_PORT = 9047;

export interface ConnectionInput {
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings | undefined;
  readonly tunnelFarEnd?: TunnelFarEnd | undefined;
}

/** How the user signs in: a login the package makes and ends, or a token the user has. */
export type SignIn =
  | { readonly kind: "password"; readonly user: string; readonly password: string }
  | { readonly kind: "token"; readonly token: string };

export interface ConnectionOptions {
  readonly origin: HttpOrigin;
  /**
   * The host and port the server knows itself by, where a tunnel leads to it: with TLS, Dremio refuses a request whose
   * `Host` is no name of its certificate where the one of the handshake is.
   */
  readonly authority: TransportAuthority | undefined;
  readonly tls: TlsMaterial | null;
  readonly signIn: SignIn;
  /** Where a name without its full path is looked up. */
  readonly context: readonly string[] | undefined;
  /** Every form of the credential a server's text is searched for before it is quoted. */
  readonly secretForms: readonly string[];
}

const METHOD_FORM = "Sign-in must be password or token. Nothing was sent.";
const USER_MISSING = "Enter User, or choose Access token under Sign-in. Nothing was sent.";
const USER_BESIDE_TOKEN = "An access token signs in without a user. Clear User. Nothing was sent.";
const PASSWORD_MISSING = "Enter Password or token. Nothing was sent.";
const PASSWORD_FORM = "Password holds half of a character, which cannot be sent. Nothing was sent.";
const TOKEN_FORM =
  "The access token holds white space or a character that is not ASCII, or is longer than 8,192 characters: paste the token alone. Nothing was sent.";
const CONTEXT_FORM = `Context must be 1 to ${MAX_PARTS} names joined by dots; a name with a dot or a quote in it stands in double quotes, such as Samples."samples.dremio.com". Nothing was sent.`;
const CLOUD =
  "This is an address of Dremio Cloud, which has another API. This package connects to Dremio Software. Nothing was sent.";
const PLAINTEXT =
  "The password or token would cross the network without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, use an SSH tunnel, or tick Send the password without TLS. Nothing was sent.";
const INVALID_SSL_MODE = "Invalid ssl.mode: expected disable, require, verify-system, verify-ca or verify-full";
const CLIENT_PAIR = "Invalid ssl.clientCert and ssl.clientKey: give both or neither";

const TOKEN = /^[\x21-\x7e]{1,8192}$/;

const text = (value: unknown): string => (typeof value === "string" ? value : "");

function signInOf(connection: ConnectionFieldValues): SignIn {
  const method = text(connection.authMethod) || "password";
  const [user, password] = [text(connection.user), text(connection.password)];
  if (method !== "password" && method !== "token") throw configError(METHOD_FORM);
  if (method === "token") {
    if (user !== "") throw configError(USER_BESIDE_TOKEN);
    if (password === "") throw configError(PASSWORD_MISSING);
    if (!TOKEN.test(password)) throw configError(TOKEN_FORM);
    return { kind: "token", token: password };
  }
  if (user === "") throw configError(USER_MISSING);
  if (password === "") throw configError(PASSWORD_MISSING);
  if (!password.isWellFormed()) throw configError(PASSWORD_FORM);
  return { kind: "password", user, password };
}

function contextOf(typed: string): readonly string[] | undefined {
  if (typed.trim() === "") return undefined;
  const names = namesOf(typed.trim());
  if (names === undefined) throw configError(CONTEXT_FORM);
  return names;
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
  const context = contextOf(text(connection.database));
  const dialled = httpOrigin("http", connection.host, connection.port ?? DEFAULT_PORT, configError);
  // Without the root's dot, which names the same host and which a certificate does not write.
  const farEnd = (tunnelFarEnd === undefined ? dialled.host : validateHost(tunnelFarEnd.host, configError)).replace(
    /\.$/,
    "",
  );
  if (/(?:^|\.)dremio\.cloud$/i.test(farEnd)) throw configError(CLOUD);
  const tls = tlsMaterial(settings, farEnd);
  const tunnelled = tunnelFarEnd !== undefined;
  const consented = connection.allowInsecureAuth === true;
  if (plaintextRefused({ host: dialled.host, tls: tls !== null, tunnelled, consented })) throw configError(PLAINTEXT);
  return {
    origin: { ...dialled, scheme: tls === null ? "http" : "https" },
    authority: tunnelFarEnd === undefined ? undefined : { host: farEnd, port: tunnelFarEnd.port },
    tls,
    signIn,
    context,
    secretForms: secretForms([signIn.kind === "token" ? signIn.token : signIn.password]),
  };
}
