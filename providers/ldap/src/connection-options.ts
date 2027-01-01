/**
 * The connection's fields as the client dials them: the address, its TLS and the sign-in. Everything a connection is
 * refused for is refused here, before a socket exists, and no refusal repeats a value.
 *
 * Every rule about the host reads the address the connection is for: through an SSH tunnel the dialled host is this
 * machine, and the certificate is the far end's.
 */
import type { ConnectionFieldValues, TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { type TlsMaterial, validateHost, validatePort } from "@libredb/provider-sdk/net";
import { NotAName, parseDn } from "./dn";
import { configError } from "./errors";
import { plaintextRefused } from "./plaintext";
import { secretForms } from "./server-text";

const DEFAULT_PORT = 389;

export interface ConnectionInput {
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings | undefined;
  readonly tunnelFarEnd?: TunnelFarEnd | undefined;
  readonly connectionId?: string | undefined;
}

export type SignIn =
  | { readonly kind: "simple"; readonly user: string; readonly password: string }
  /** The client certificate of the TLS handshake is the sign-in (SASL EXTERNAL). */
  | { readonly kind: "certificate" }
  | { readonly kind: "anonymous" };

export interface ConnectionOptions {
  /** The host a socket dials, an IPv6 literal without brackets. */
  readonly host: string;
  readonly port: number;
  /** "{host}:{port}", IPv6 in brackets. */
  readonly display: string;
  /**
   * What a refused password is known by: the same, or where an SSH tunnel is dialled the connection and the far end of
   * its tunnel, whose name is one of the network behind it.
   */
  readonly server: string;
  readonly tls: TlsMaterial | null;
  /** Whether TLS starts on the plain connection, with StartTLS, and not with the connection itself. */
  readonly startsTls: boolean;
  readonly signIn: SignIn;
  /** The base of a search that names none, or undefined for the server's own. */
  readonly baseDn: string | undefined;
  /** Every form of the password a server's text is searched for before it is quoted. */
  readonly secretForms: readonly string[];
}

/** The most bytes of a user or a password. */
const MAX_SIGN_IN = 1_024;
const CONTROL = /\p{Cc}/u;

const ONE_SERVER = "Host takes one server and not a list. Nothing was sent.";
const NAME_ALONE = "Host takes the name alone. Choose the protocol under SSL / TLS. Nothing was sent.";
const NO_PATH = "Host takes no path. Write the Base DN in its own field. Nothing was sent.";
const NEEDS_BOTH =
  "Sign-in Simple needs a User and a Password. Choose Anonymous to connect without them. Nothing was sent.";
const NEEDS_USER = "Password needs a User. Nothing was sent.";
const NEEDS_PASSWORD =
  "User needs a Password. A server may take a name without a password for a success without a sign-in. Nothing was sent.";
const ANONYMOUS_ALONE =
  "Sign-in Anonymous takes no User and no Password. Clear them, or choose Simple. Nothing was sent.";
const CERTIFICATE_ALONE = "Sign-in Client certificate takes no User and no Password. Nothing was sent.";
const NEEDS_CERTIFICATE =
  "Sign-in Client certificate needs an SSL mode and a client certificate with its key under SSL / TLS. Nothing was sent.";
const SIGN_IN_FORM = "Sign-in is simple, certificate or anonymous. Nothing was sent.";
const TLS_START_FORM = "TLS starts is connect or starttls. Nothing was sent.";
const START_NEEDS_TLS = "StartTLS needs an SSL mode. Choose one under SSL / TLS. Nothing was sent.";
const PLAINTEXT =
  "The password would cross the network without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, use an SSH tunnel, or tick Send the password without TLS. Nothing was sent.";
const INVALID_SSL_MODE = "Invalid ssl.mode: expected disable, require, verify-system, verify-ca or verify-full";
const CLIENT_PAIR = "Invalid ssl.clientCert and ssl.clientKey: give both or neither";

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function hostOf(value: unknown): string {
  const written = text(value);
  if (/^ldaps?:\/\//i.test(written.trim())) throw configError(NAME_ALONE);
  if (/[,\s]/.test(written.trim())) throw configError(ONE_SERVER);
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

function signInOf(connection: ConnectionFieldValues, tls: TlsMaterial | null): SignIn {
  const kind = text(connection.signIn) || "simple";
  const user = checked("User", text(connection.user));
  const password = checked("Password", text(connection.password));
  if (kind === "anonymous" || kind === "certificate") {
    const isAnonymous = kind === "anonymous";
    if (user !== "" || password !== "") throw configError(isAnonymous ? ANONYMOUS_ALONE : CERTIFICATE_ALONE);
    if (!isAnonymous && tls?.cert === undefined) throw configError(NEEDS_CERTIFICATE);
    return { kind };
  }
  if (kind !== "simple") throw configError(SIGN_IN_FORM);
  if (user === "" && password === "") throw configError(NEEDS_BOTH);
  if (user === "") throw configError(NEEDS_USER);
  if (password === "") throw configError(NEEDS_PASSWORD);
  return { kind, user, password };
}

function startsTlsOf(value: unknown, tls: TlsMaterial | null): boolean {
  const word = text(value) || "connect";
  if (word === "connect") return false;
  if (word !== "starttls") throw configError(TLS_START_FORM);
  if (tls === null) throw configError(START_NEEDS_TLS);
  return true;
}

function baseDnOf(value: unknown): string | undefined {
  const written = text(value).trim();
  if (written === "") return undefined;
  try {
    parseDn(written);
  } catch (error) {
    if (!(error instanceof NotAName)) throw error;
    throw configError(`Base DN is no DN at character ${error.at + 1}. ${error.message} Nothing was sent.`);
  }
  return written;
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
  const { connection, tls: settings, tunnelFarEnd, connectionId } = input;
  const port = validatePort(connection.port ?? DEFAULT_PORT, configError);
  const host = hostOf(connection.host);
  // Without the root's dot, which names the same host and which a certificate does not write.
  const farEnd = (tunnelFarEnd === undefined ? host : validateHost(tunnelFarEnd.host, configError)).replace(/\.$/, "");
  const tls = tlsMaterial(settings, unbracketed(farEnd));
  const startsTls = startsTlsOf(connection.tlsStart, tls);
  const signIn = signInOf(connection, tls);
  const tunnelled = tunnelFarEnd !== undefined;
  const consented = connection.allowInsecureAuth === true;
  if (signIn.kind === "simple" && plaintextRefused({ host, tls: tls !== null, tunnelled, consented })) {
    throw configError(PLAINTEXT);
  }
  return {
    host: unbracketed(host),
    port,
    display: `${host}:${port}`,
    server: (tunnelled ? `${connectionId} ${farEnd}:${tunnelFarEnd.port}` : `${farEnd}:${port}`).toLowerCase(),
    tls,
    startsTls,
    signIn,
    baseDn: baseDnOf(connection.database),
    secretForms: secretForms(signIn.kind === "simple" ? [signIn.password] : []),
  };
}
