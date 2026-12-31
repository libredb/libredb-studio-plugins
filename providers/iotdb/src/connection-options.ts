/**
 * The connection's fields as the package dials them: the address, its TLS, the user, the model of the data, where the
 * tree starts or a table is looked for, and the time zone. Everything a connection is refused for is refused here, before a socket
 * exists, and no refusal repeats a value but the time zone, which is no field of the dialog.
 *
 * Every rule about the host reads the address the connection is for: through an SSH tunnel the dialled host is this
 * machine, and the certificate is the far end's.
 */
import type { ConnectionFieldValues, TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { httpOrigin, type TlsMaterial, validateHost } from "@libredb/provider-sdk/net";
import { configError } from "./errors";
import { parsePath } from "./names";
import { plaintextRefused } from "./plaintext";
import { secretForms } from "./server-text";
import { shownSentence } from "./shown";

const DEFAULT_PORT = 6667;

/** The model a session speaks, which the engine decides: the server's word for it. */
export type Dialect = "tree" | "table";

export interface ConnectionInput {
  readonly engine: string;
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings | undefined;
  readonly tunnelFarEnd?: TunnelFarEnd | undefined;
  readonly timezone?: string | undefined;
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
  readonly dialect: Dialect;
  readonly user: string;
  readonly password: string;
  /** The nodes the tree starts from, `root` alone unless the connection names a branch. */
  readonly branch: readonly string[];
  /** The database a table name without one is looked for in; the tree model has none. */
  readonly database: string | undefined;
  /** The zone a time without one is read in. */
  readonly timezone: string;
  /** Every form of the password a server's text is searched for before it is quoted. */
  readonly secretForms: readonly string[];
}

/** The password the server is delivered with, which is the first word of every path as well and so no secret. */
export const DELIVERED_PASSWORD = "root";
const USER_MISSING = "User is required. Nothing was sent.";
const PASSWORD_MISSING = "Password is required, since IoTDB signs nobody in without one. Nothing was sent.";
const USER_FORM = "User must not hold a control character. Nothing was sent.";
const DATABASE_FORM = "Database is a name of 1 to 64 characters without a control character. Nothing was sent.";
const BRANCH_FORM = "Branch is a path that begins with root, such as root.ln. Nothing was sent.";
const PLAINTEXT =
  "The password would cross the network without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, use an SSH tunnel, or tick Send the password without TLS. Nothing was sent.";
const INVALID_SSL_MODE = "Invalid ssl.mode: expected disable, require, verify-system, verify-ca or verify-full";
const CLIENT_PAIR = "Invalid ssl.clientCert and ssl.clientKey: give both or neither";

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function databaseOf(value: unknown): string | undefined {
  const name = text(value);
  if (name === "") return undefined;
  if (name.length > 64 || /\p{Cc}/u.test(name)) throw configError(DATABASE_FORM);
  return name;
}

function branchOf(value: unknown): readonly string[] {
  const path = text(value);
  if (path === "") return ["root"];
  const nodes = parsePath(path);
  if (nodes === undefined) throw configError(BRANCH_FORM);
  return nodes;
}

function userOf(value: unknown): string {
  const user = text(value);
  if (user === "") throw configError(USER_MISSING);
  if (/\p{Cc}/u.test(user)) throw configError(USER_FORM);
  return user;
}

/** The other names of UTC. */
const UTC_NAMES = /^(?:Etc\/)?(?:UTC|UCT|GMT(?:[+-]?0)?|Greenwich|Universal|Zulu)$/i;

/** The zone as the server is told it, UTC where the connection has none. Only a name is taken, never an offset. */
function timezoneOf(zone: string | undefined): string {
  if (zone === undefined || zone === "" || UTC_NAMES.test(zone)) return "UTC";
  try {
    if (/^[+-]/.test(zone)) throw new RangeError("an offset is no name");
    Intl.DateTimeFormat("en", { timeZone: zone });
    return zone;
  } catch {
    throw configError(
      shownSentence(`${zone.slice(0, 64)} is not the name of a time zone, such as Europe/Rome. Nothing was sent.`),
    );
  }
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
  const user = userOf(connection.user);
  const password = text(connection.password);
  if (password === "") throw configError(PASSWORD_MISSING);
  const dialled = httpOrigin("http", connection.host, connection.port ?? DEFAULT_PORT, configError);
  const dialect = input.engine === "iotdbtable" ? "table" : "tree";
  const branch = branchOf(dialect === "tree" ? connection.database : undefined);
  const database = dialect === "table" ? databaseOf(connection.database) : undefined;
  const timezone = timezoneOf(input.timezone);
  // Without the root's dot, which names the same host and which a certificate does not write.
  const farEnd = (tunnelFarEnd === undefined ? dialled.host : validateHost(tunnelFarEnd.host, configError)).replace(
    /\.$/,
    "",
  );
  const tls = tlsMaterial(settings, farEnd);
  const tunnelled = tunnelFarEnd !== undefined;
  const consented = connection.allowInsecureAuth === true;
  if (plaintextRefused({ host: dialled.host, tls: tls !== null, tunnelled, consented })) throw configError(PLAINTEXT);
  return {
    endpoint: {
      host: dialled.host.replace(/^\[(.*)\]$/, "$1"),
      port: dialled.port,
      display: `${dialled.host}:${dialled.port}`,
      tls,
    },
    dialect,
    user,
    password,
    branch,
    database,
    timezone,
    secretForms:
      password === DELIVERED_PASSWORD ? [] : [...secretForms([password]), JSON.stringify(password).slice(1, -1)],
  };
}
