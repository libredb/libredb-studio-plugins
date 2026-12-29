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

export interface RedshiftEndpoint {
  /** An IPv6 literal without brackets. */
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
  readonly tls: TlsMaterial | null;
}

const DEFAULT_PORT = 5_439;
/** The longest name Redshift takes, in bytes. A user of temporary credentials has `IAM:` and more before it. */
const MAX_NAME_BYTES = 512;
const MAX_PASSWORD_BYTES = 4_096;

function refused(sentence: string): Error {
  return configError(`${sentence} Nothing was sent.`);
}

/** "{host}:{port}", IPv6 in brackets. */
export function displayed(host: string, port: number): string {
  return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}

/** The endpoint as AWS's console shows it, or a part of a driver's address: more than the name Host takes. */
function isMoreThanAName(host: string): boolean {
  const colons = host.split(":").length - 1;
  return host.includes("/") || host.startsWith("jdbc:") || colons === 1 || /\]:/.test(host);
}

export function readConnectionOptions({ connection, tls: settings, tunnelFarEnd }: ConnectionInput): RedshiftEndpoint {
  if (typeof connection.host !== "string" || connection.host === "") {
    throw refused("Host is required: the endpoint of the cluster or workgroup.");
  }
  if (isMoreThanAName(connection.host)) {
    throw refused(
      "Host takes the endpoint's name alone: leave out jdbc:redshift://, the port and the database, which have their own fields.",
    );
  }
  const user = textOf(connection.user, "User", MAX_NAME_BYTES);
  const password = textOf(connection.password, "Password", MAX_PASSWORD_BYTES);
  const database = textOf(connection.database, "Database", MAX_NAME_BYTES);
  const origin = httpOrigin("http", connection.host, connection.port ?? DEFAULT_PORT, refused);
  const host = unbracketed(origin.host);
  const tls = tlsMaterial(settings, withoutTrailingDot(unbracketed(tunnelFarEnd?.host ?? host)));
  const consented = flagOf(connection.allowInsecureAuth, "Send the password without TLS");
  if (
    plaintextRefused({ host, tunnelled: tunnelFarEnd !== undefined, tls: tls !== null, hasPassword: true, consented })
  ) {
    throw refused(
      'This connection would send its password without TLS to a host that is not this machine, where anyone on the path can read it. Choose an SSL mode under SSL / TLS, or tick "Send the password without TLS".',
    );
  }
  return Object.freeze({ host, port: origin.port, user, password, database, tls });
}

/** A field that is needed. @throws Where it is empty, too long, or holds a NUL, which ends a text in the protocol. */
function textOf(value: unknown, label: string, maxBytes: number): string {
  if (value === undefined || value === null || value === "") throw refused(`${label} is required.`);
  if (typeof value !== "string") throw refused(`${label} must be text.`);
  if (Buffer.byteLength(value, "utf8") > maxBytes) throw refused(`${label} is longer than ${maxBytes} bytes.`);
  if (value.includes("\0")) throw refused(`${label} holds a character that cannot be sent.`);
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
