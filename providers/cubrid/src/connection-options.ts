/**
 * The endpoint of a connection, read from its fields after every refusal of the connection's rules. Nothing here opens
 * a socket, and no refusal repeats a value.
 *
 * A connection sent to Studio's API arrives as the caller wrote it, so every field is checked for its type before it is
 * read, and the rules the dialog checks are checked again.
 */
import type { ConnectionFieldValues, TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { httpOrigin, type TlsMaterial } from "@libredb/provider-sdk/net";
import { type Charset, charsetOf, TEXT_ENCODINGS } from "./charset";
import { configError } from "./errors";
import { plaintextRefused } from "./plaintext";

/** What the endpoint is read from: the open context's connection, TLS settings and tunnel. */
export interface ConnectionInput {
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings;
  readonly tunnelFarEnd?: TunnelFarEnd;
}

export interface CubridEndpoint {
  /** An IPv6 literal without brackets. */
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  /** Empty for a user without one. */
  readonly password: string;
  readonly charset: Charset;
  readonly tls: TlsMaterial | null;
  /** Whether Studio carries the connection through an SSH tunnel, which reaches one port alone. */
  readonly tunnelled: boolean;
}

const DEFAULT_PORT = 33_000;
/** The broker reads each of the three from 32 bytes with a NUL behind it, and cuts a longer one without a word. */
export const MAX_FIELD_BYTES = 31;

/** U+0000 to U+001F and DEL, built from the code points so no control character is written into this file. */
const CONTROL = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}]`);

function refused(sentence: string): Error {
  return configError(`${sentence} Nothing was sent.`);
}

/** "{host}:{port}", IPv6 in brackets. */
export function displayed(host: string, port: number): string {
  return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}

export function readConnectionOptions({ connection, tls: settings, tunnelFarEnd }: ConnectionInput): CubridEndpoint {
  const charset = charsetIn(connection.textEncoding);
  const database = signInText(connection.database, "Database", charset);
  const user = signInText(connection.user, "User", charset);
  const password = signInText(connection.password, "Password", charset);
  if (typeof connection.host !== "string" || connection.host === "") throw refused("Host is required.");
  // The broker signs an empty user in as PUBLIC.
  if (database === "" || user === "") throw refused("Database and User are required.");
  if (database.includes("@")) {
    throw refused("Database takes a name without a host: the server's address goes into Host.");
  }
  const origin = httpOrigin("http", connection.host, connection.port ?? DEFAULT_PORT, refused);
  const host = unbracketed(origin.host);
  const tunnelled = tunnelFarEnd !== undefined;
  const tls = tlsMaterial(settings, withoutTrailingDot(unbracketed(tunnelFarEnd?.host ?? host)));
  const consented = flagOf(connection.allowInsecureAuth, "Send the password without TLS");
  if (plaintextRefused({ host, tunnelled, tls: tls !== null, consented })) {
    throw refused(
      'This connection would send its password without TLS to a host that is not this machine, where anyone on the path can read it, and every statement and row. Choose an SSL mode under SSL / TLS, or tick "Send the password without TLS".',
    );
  }
  return Object.freeze({ host, port: origin.port, database, user, password, charset, tls, tunnelled });
}

function charsetIn(value: unknown): Charset {
  if (value === undefined || value === null || value === "") return charsetOf("utf-8");
  const name = TEXT_ENCODINGS.find((each) => each === value);
  if (name === undefined) throw refused("Text encoding is one of utf-8, iso-8859-1 and euc-kr.");
  return charsetOf(name);
}

/** A text the sign-in carries, empty where the field is. */
function signInText(value: unknown, label: string, charset: Charset): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw refused(`${label} must be text.`);
  if (CONTROL.test(value)) throw refused(`${label} may not contain a control character.`);
  const bytes = charset.encode(value);
  if (bytes === undefined) throw refused(`${label} holds a character that ${charset.name} does not have.`);
  if (bytes.length > MAX_FIELD_BYTES) {
    throw refused(
      label === "Password"
        ? `CUBRID passwords have at most ${MAX_FIELD_BYTES} bytes.`
        : `${label} is longer than ${MAX_FIELD_BYTES} bytes.`,
    );
  }
  return value;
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
