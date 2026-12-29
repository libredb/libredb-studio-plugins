/**
 * The endpoint of a connection, read from its fields after every refusal of the connection's rules. Nothing here opens
 * a socket, and no refusal repeats a value.
 *
 * A connection sent to Studio's API arrives as the caller wrote it, so every field is checked for its type before it is
 * read, and the rules the dialog checks are checked again.
 */
import type { ConnectionFieldValues, TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { httpOrigin, type TlsMaterial } from "@libredb/provider-sdk/net";
import { configError } from "./errors";
import { plaintextRefused } from "./plaintext";

/** What the endpoint is read from: the open context's connection, TLS settings and tunnel. */
export interface ConnectionInput {
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings;
  readonly tunnelFarEnd?: TunnelFarEnd;
}

export interface HanaEndpoint {
  /** An IPv6 literal without brackets. */
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  /** The tenant to connect to, where Port may be another database's. */
  readonly database: string | undefined;
  readonly schema: string | undefined;
  readonly tls: TlsMaterial | null;
  /** Whether Studio carries the connection through an SSH tunnel, which reaches one port alone. */
  readonly tunnelled: boolean;
}

const DEFAULT_PORT = 30_015;
/** The longest name SAP HANA takes. */
const MAX_NAME_CHARACTERS = 127;
const MAX_PASSWORD_BYTES = 4_096;

/** U+0000 to U+001F and DEL, built from the code points so no control character is written into this file. */
const CONTROL = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}]`);

function refused(sentence: string): Error {
  return configError(`${sentence} Nothing was sent.`);
}

/** "{host}:{port}", IPv6 in brackets. */
export function displayed(host: string, port: number): string {
  return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}

export function readConnectionOptions({ connection, tls: settings, tunnelFarEnd }: ConnectionInput): HanaEndpoint {
  const user = nameOf(connection.user, "User");
  const password = passwordOf(connection.password);
  const database = nameOf(connection.database, "Database");
  const schema = nameOf(connection.schema, "Schema");
  if (typeof connection.host !== "string" || connection.host === "") throw refused("Host is required.");
  if (user === undefined || password === undefined) throw refused("User and Password are required.");
  const origin = httpOrigin("http", connection.host, connection.port ?? DEFAULT_PORT, refused);
  const host = unbracketed(origin.host);
  const tunnelled = tunnelFarEnd !== undefined;
  const tls = tlsMaterial(settings, withoutTrailingDot(unbracketed(tunnelFarEnd?.host ?? host)));
  const consented = flagOf(connection.allowInsecureAuth, "Connect without TLS");
  if (plaintextRefused({ host, tunnelled, tls: tls !== null, consented })) {
    throw refused(
      'This connection would run without TLS to a host that is not this machine, where anyone on the path can read and change statements and rows. Choose an SSL mode under SSL / TLS, or tick "Connect without TLS".',
    );
  }
  return Object.freeze({ host, port: origin.port, user, password, database, schema, tls, tunnelled });
}

function textOf(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw refused(`${label} must be text.`);
  return value;
}

function nameOf(value: unknown, label: string): string | undefined {
  const name = textOf(value, label);
  if (name === undefined) return undefined;
  if (name.length > MAX_NAME_CHARACTERS) throw refused(`${label} is longer than ${MAX_NAME_CHARACTERS} characters.`);
  if (CONTROL.test(name)) throw refused(`${label} may not contain a control character.`);
  return name;
}

function passwordOf(value: unknown): string | undefined {
  const password = textOf(value, "Password");
  if (password === undefined) return undefined;
  if (Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES) {
    throw refused(`Password is longer than ${MAX_PASSWORD_BYTES} bytes.`);
  }
  if (password.includes("\0")) throw refused("Password may not contain a NUL character.");
  return password;
}

function flagOf(value: unknown, label: string): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== "boolean") throw refused(`"${label}" must be true or false.`);
  return value;
}

/**
 * Whether each SSL mode verifies the server's certificate, null for plain text. `require` encrypts without checking,
 * and every `verify-` mode checks the certificate and the name it was given for.
 */
const VERIFY_BY_MODE: Readonly<Record<string, boolean | null>> = Object.freeze({
  disable: null,
  require: false,
  "verify-system": true,
  "verify-ca": true,
  "verify-full": true,
});

/** The TLS the mode yields for `identity`, or null for plain text: no settings, or the mode `disable`. */
function tlsMaterial(settings: TlsSettings | undefined, identity: string): TlsMaterial | null {
  if (settings === undefined) return null;
  if (!Object.hasOwn(VERIFY_BY_MODE, settings.mode)) {
    throw refused("SSL mode is one of disable, require, verify-system, verify-ca and verify-full.");
  }
  const verify = VERIFY_BY_MODE[settings.mode];
  if (verify === null || verify === undefined) return null;
  const ca = pem(settings.caCert);
  const cert = pem(settings.clientCert);
  const key = pem(settings.clientKey);
  if ((cert === undefined) !== (key === undefined)) {
    throw refused("A client certificate and its key go together: give both or neither.");
  }
  return {
    rejectUnauthorized: settings.rejectUnauthorized ?? verify,
    ...(ca === undefined ? {} : { ca }),
    ...(cert === undefined ? {} : { cert }),
    ...(key === undefined ? {} : { key }),
    identity,
  };
}

/** A PEM field as bytes; an empty field is left out, because a cleared form field is not a certificate. */
function pem(value: string | undefined): Buffer | undefined {
  return value === undefined || value === "" ? undefined : Buffer.from(value, "utf8");
}

function unbracketed(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/** One trailing dot of a DNS name is no part of the name a certificate is for. */
function withoutTrailingDot(host: string): string {
  return host.endsWith(".") ? host.slice(0, -1) : host;
}
