/**
 * The connection's fields as the client dials them: the address, its TLS and what it signs in with. Everything a
 * connection is refused for is refused here, before a transport exists, and no refusal repeats a value.
 *
 * Every rule about the host reads the address the connection is for: through an SSH tunnel the dialled host is this
 * machine, and the certificate is the far end's.
 */
import type { ConnectionFieldValues, TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { type HttpOrigin, httpOrigin, type TlsMaterial, validateHost } from "@libredb/provider-sdk/net";
import { configError } from "./errors";
import { isPlaceName } from "./names";
import { plaintextRefused } from "./plaintext";

const DEFAULT_PORT = 8080;
const MAX_USER = 256;
const MAX_PASSWORD = 6_000;

export interface ConnectionInput {
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings | undefined;
  readonly tunnelFarEnd?: TunnelFarEnd | undefined;
}

export interface ConnectionOptions {
  readonly origin: HttpOrigin;
  readonly tls: TlsMaterial | null;
  /** The header the connection signs in with, or undefined where it sends none. */
  readonly authorization: string | undefined;
  /** What of the sign-in no answer may show: the token, or the password and the text it is sent as. */
  readonly secrets: readonly string[];
  /** Whether the server is told who asks, by a header or by a client certificate. */
  readonly signsIn: boolean;
  /** The one tenant the tree shows, or undefined for every one the user may list. */
  readonly tenant: string | undefined;
  readonly namespace: string | undefined;
}

/** What a header may hold: visible ASCII. */
const PLAIN = /^[\x21-\x7e]*$/;
const PREFIXED = /^(?:token:|bearer(?:\s|$))/i;

const USER_FORM = "User must hold at most 256 plain characters without spaces or a colon. Nothing was sent.";
const USER_ALONE = "User needs a password. Fill it in, or clear User. Nothing was sent.";
const PREFIX = "Paste the token alone, without token: or Bearer before it. Nothing was sent.";
const PASSWORD_FORM =
  "Token or password must hold at most 6,000 plain characters without spaces, since it is sent as a header. Nothing was sent.";
const PLAINTEXT =
  "The token or password would cross the network without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, use an SSH tunnel, or tick Send the token or password without TLS. Nothing was sent.";
const TENANT_FORM = "Tenant takes 1 to 256 letters, digits, and - _ = : . characters. Nothing was sent.";
const NAMESPACE_FORM =
  "Namespace takes 1 to 256 letters, digits, and - _ = : . characters, without the tenant before it. Nothing was sent.";
const NAMESPACE_ALONE = "Namespace needs the tenant it is in. Fill in Tenant. Nothing was sent.";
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

/** What the connection signs in with: a token by itself, and a password where there is a user. */
function signIn(user: string, password: string): Pick<ConnectionOptions, "authorization" | "secrets"> {
  if (user.length > MAX_USER || !PLAIN.test(user) || user.includes(":")) throw configError(USER_FORM);
  if (user !== "" && password === "") throw configError(USER_ALONE);
  if (user === "" && PREFIXED.test(password)) throw configError(PREFIX);
  if (password.length > MAX_PASSWORD || !PLAIN.test(password)) throw configError(PASSWORD_FORM);
  if (password === "") return { authorization: undefined, secrets: [] };
  if (user === "") return { authorization: `Bearer ${password}`, secrets: [password] };
  const both = Buffer.from(`${user}:${password}`, "utf8").toString("base64");
  return { authorization: `Basic ${both}`, secrets: [password, both] };
}

function scopeOf(connection: ConnectionFieldValues): Pick<ConnectionOptions, "tenant" | "namespace"> {
  const [tenant, namespace] = [text(connection.database), text(connection.schema)];
  if (tenant !== "" && !isPlaceName(tenant)) throw configError(TENANT_FORM);
  if (namespace !== "" && !isPlaceName(namespace)) throw configError(NAMESPACE_FORM);
  if (namespace !== "" && tenant === "") throw configError(NAMESPACE_ALONE);
  return { tenant: tenant === "" ? undefined : tenant, namespace: namespace === "" ? undefined : namespace };
}

export function readConnectionOptions(input: ConnectionInput): ConnectionOptions {
  const { connection, tls: settings, tunnelFarEnd } = input;
  const { authorization, secrets } = signIn(text(connection.user), text(connection.password));
  const scope = scopeOf(connection);
  const dialled = httpOrigin("http", connection.host, connection.port ?? DEFAULT_PORT, configError);
  // Without the root's dot, which names the same host and which a certificate does not write.
  const farEnd = (tunnelFarEnd === undefined ? dialled.host : validateHost(tunnelFarEnd.host, configError)).replace(
    /\.$/,
    "",
  );
  const tls = tlsMaterial(settings, farEnd);
  const tunnelled = tunnelFarEnd !== undefined;
  const consented = connection.allowInsecureAuth === true;
  if (
    authorization !== undefined &&
    plaintextRefused({ host: dialled.host, tls: tls !== null, tunnelled, consented })
  ) {
    throw configError(PLAINTEXT);
  }
  return {
    origin: { ...dialled, scheme: tls === null ? "http" : "https" },
    tls,
    authorization,
    secrets,
    signsIn: authorization !== undefined || tls?.cert !== undefined,
    ...scope,
  };
}
