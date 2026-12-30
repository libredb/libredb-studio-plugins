/**
 * The connection's fields as the package dials them: the address, its TLS, the user and the schema a name without one
 * is looked for in. Everything a connection is refused for is refused here, before a socket exists, and no refusal
 * repeats a value.
 *
 * Every rule about the host reads the address the connection is for: through an SSH tunnel the dialled host is this
 * machine, and the certificate is the far end's.
 */
import type { ConnectionFieldValues, TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { httpOrigin, type TlsMaterial, validateHost, validatePort } from "@libredb/provider-sdk/net";
import { configError } from "./errors";
import { secretForms } from "./server-text";

const DEFAULT_PORT = 8563;
const MAX_SCHEMA = 128;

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
  /** The address the connection is for as a URL writes it, `host:port`. */
  readonly display: string;
  readonly tls: TlsMaterial;
}

export interface ConnectionOptions {
  readonly endpoint: Endpoint;
  readonly user: string;
  readonly password: string;
  /** The schema a name without one is looked for in. */
  readonly schema: string | undefined;
  /** Every form of the password a server's text is searched for before it is quoted. */
  readonly secretForms: readonly string[];
}

const USER_MISSING = "User is required. Nothing was sent.";
const USER_FORM = "User must not hold a control character. Nothing was sent.";
const PASSWORD_MISSING = "Password is required. Nothing was sent.";
const SCHEMA_FORM = "Schema is a name of 1 to 128 characters without a control character. Nothing was sent.";
const HOST_FORM =
  "Host takes one host name or address. A fingerprint, as in Exasol's own tools, is not used: paste the server's certificate under CA Certificate instead. Nothing was sent.";
const TLS_ONLY =
  "Exasol takes TLS only. Choose verify-ca or verify-full under SSL / TLS and paste the server's certificate, or verify-system. Nothing was sent.";
const CA_MISSING =
  "Paste the server's certificate, or the one that signed it, under CA Certificate, or choose verify-system for one from a public authority. Nothing was sent.";
const NO_CLIENT_CERTIFICATE =
  "Exasol asks for no client certificate. Clear Client Certificate and Client Key. Nothing was sent.";
const SERVER_NAME_FORM = "TLS server name takes one host name or address, such as localhost. Nothing was sent.";

const VERIFYING_MODES: ReadonlySet<string> = new Set(["verify-system", "verify-ca", "verify-full"]);

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function userOf(value: unknown): string {
  const user = text(value);
  if (user === "") throw configError(USER_MISSING);
  if (/\p{Cc}/u.test(user)) throw configError(USER_FORM);
  return user;
}

function schemaOf(value: unknown): string | undefined {
  const name = text(value);
  if (name === "") return undefined;
  if (name.length > MAX_SCHEMA || /\p{Cc}/u.test(name)) throw configError(SCHEMA_FORM);
  return name;
}

const unbracketed = (host: string): string => host.replace(/^\[(.*)\]$/, "$1");

/** The TLS of the connection, whose certificate is always checked, for `identity`. */
function tlsOf(settings: TlsSettings | undefined, identity: string): TlsMaterial {
  if (settings === undefined || !VERIFYING_MODES.has(settings.mode) || settings.rejectUnauthorized === false) {
    throw configError(TLS_ONLY);
  }
  // An empty field is left out, because a cleared form field is no certificate.
  if (text(settings.clientCert) !== "" || text(settings.clientKey) !== "") throw configError(NO_CLIENT_CERTIFICATE);
  const ca = text(settings.caCert);
  if (ca === "" && settings.mode !== "verify-system") throw configError(CA_MISSING);
  return { rejectUnauthorized: true, ...(ca === "" ? {} : { ca: Buffer.from(ca, "utf8") }), identity };
}

export function readConnectionOptions({ connection, tls, tunnelFarEnd }: ConnectionInput): ConnectionOptions {
  const user = userOf(connection.user);
  const password = text(connection.password);
  if (password === "") throw configError(PASSWORD_MISSING);
  if (/[/,]|\.\./.test(text(connection.host))) throw configError(HOST_FORM);
  const dialled = httpOrigin("https", connection.host, connection.port ?? DEFAULT_PORT, configError);
  const schema = schemaOf(connection.database);
  const meant =
    tunnelFarEnd === undefined
      ? dialled
      : { host: validateHost(tunnelFarEnd.host, configError), port: validatePort(tunnelFarEnd.port, configError) };
  const serverName = text(connection.tlsServerName);
  const named = serverName === "" ? meant.host : validateHost(serverName, () => configError(SERVER_NAME_FORM));
  return {
    endpoint: {
      host: unbracketed(dialled.host),
      port: dialled.port,
      display: `${meant.host}:${meant.port}`,
      // Without the root's dot, which names the same host and which a certificate does not write.
      tls: tlsOf(tls, unbracketed(named).replace(/\.$/, "")),
    },
    user,
    password,
    schema,
    secretForms: [...secretForms([password]), JSON.stringify(password).slice(1, -1)],
  };
}
