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

export type HiveEngine = "hive" | "impala";

/** What the endpoint is read from: the open context's engine, connection, TLS settings and tunnel. */
export interface ConnectionInput {
  readonly engine: string;
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings;
  readonly tunnelFarEnd?: TunnelFarEnd;
}

export interface HiveEndpoint {
  readonly engine: HiveEngine;
  /** An IPv6 literal without brackets. */
  readonly host: string;
  readonly port: number;
  readonly transport: "binary" | "http";
  /** The path of the HTTP endpoint, without its first slash. */
  readonly path: string;
  /** Whether the transport logs in, with SASL PLAIN or HTTP Basic. */
  readonly auth: "password" | "none";
  /** The user as sent, `anonymous` where the field is empty. */
  readonly user: string;
  /** The password as sent, `anonymous` where the field is empty. */
  readonly password: string;
  /** The password of the connection, where it has one: what no text of the package may hold. */
  readonly secrets: readonly string[];
  readonly database: string;
  readonly tls: TlsMaterial | null;
  /** "{host}:{port}", IPv6 in brackets. */
  readonly display: string;
}

const DEFAULT_PORT: Readonly<Record<HiveEngine, number>> = { hive: 10_000, impala: 21_050 };
const DEFAULT_AUTH: Readonly<Record<HiveEngine, HiveEndpoint["auth"]>> = { hive: "password", impala: "none" };
const DEFAULT_PATH = "cliservice";
export const DEFAULT_DATABASE = "default";
/** What an empty user and an empty password are sent as: a server that checks no password still refuses an empty one. */
const ANONYMOUS = "anonymous";

const MAX_USER_CHARACTERS = 1_024;
const MAX_PASSWORD_CHARACTERS = 4_096;
const MAX_DATABASE_CHARACTERS = 128;

const PLAIN_PATH = /^[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/;
/** U+0000 to U+001F and DEL, built from the code points so no control character is written into this file. */
const CONTROL = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}]`);

function refused(sentence: string): Error {
  return configError(`${sentence} Nothing was sent.`);
}

export function readConnectionOptions(input: ConnectionInput): HiveEndpoint {
  const { connection } = input;
  if (input.engine !== "hive" && input.engine !== "impala") throw refused("This package serves no such engine.");
  const engine = input.engine;
  const transport = wordOf(connection.thriftTransport, "Transport", ["binary", "http"], "binary");
  const auth = wordOf(connection.thriftAuth, "Authentication", ["password", "none"], DEFAULT_AUTH[engine]);
  const path = pathOf(connection.apiPath, transport);
  const user = textOf(connection.user, "User", MAX_USER_CHARACTERS);
  const password = textOf(connection.password, "Password", MAX_PASSWORD_CHARACTERS);
  const database = textOf(connection.database, "Database", MAX_DATABASE_CHARACTERS) ?? DEFAULT_DATABASE;
  if (password !== undefined && auth === "none") {
    throw refused(
      "A password is set but Authentication is None, so the server would never check it. Choose User and password, or clear the password.",
    );
  }
  if (transport === "http" && user?.includes(":")) {
    throw refused("User may not contain : over HTTP, where it separates the user from the password.");
  }
  if (typeof connection.host !== "string" || connection.host === "") throw refused("Host is required.");
  const origin = httpOrigin("http", connection.host, connection.port ?? DEFAULT_PORT[engine], refused);
  if (engine === "impala" && transport === "http" && origin.port === DEFAULT_PORT.impala) {
    throw refused("Port 21050 is Impala's binary port: its HTTP port is usually 28000.");
  }
  const host = unbracketed(origin.host);
  const tunnelled = input.tunnelFarEnd !== undefined;
  const tls = tlsMaterial(input.tls, withoutTrailingDot(unbracketed(input.tunnelFarEnd?.host ?? host)));
  const consented = flagOf(connection.allowInsecureAuth, "Send the password without TLS");
  if (plaintextRefused({ host, tunnelled, tls: tls !== null, hasPassword: password !== undefined, consented })) {
    throw refused(
      'This connection would send its password without TLS to a host that is not this machine, where anyone on the path can read it. Choose an SSL mode under SSL / TLS, or tick "Send the password without TLS".',
    );
  }
  return Object.freeze({
    engine,
    host,
    port: origin.port,
    transport,
    path,
    auth,
    user: user ?? ANONYMOUS,
    password: password ?? ANONYMOUS,
    secrets: password === undefined ? [] : [password],
    database,
    tls,
    display: host.includes(":") ? `[${host}]:${origin.port}` : `${host}:${origin.port}`,
  });
}

function wordOf<Word extends string>(value: unknown, label: string, words: readonly Word[], absent: Word): Word {
  if (value === undefined || value === null || value === "") return absent;
  const word = words.find((each) => each === value);
  if (word === undefined) throw refused(`${label} is one of ${words.join(" and ")}.`);
  return word;
}

function textOf(value: unknown, label: string, maxCharacters: number): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw refused(`${label} must be text.`);
  if (value.length > maxCharacters) throw refused(`${label} is longer than ${maxCharacters} characters.`);
  if (CONTROL.test(value)) throw refused(`${label} may not contain a control character.`);
  return value;
}

function flagOf(value: unknown, label: string): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== "boolean") throw refused(`"${label}" must be true or false.`);
  return value;
}

function pathOf(value: unknown, transport: HiveEndpoint["transport"]): string {
  const path = textOf(value, "HTTP Path", 1_024);
  if (path === undefined) return DEFAULT_PATH;
  if (transport === "binary") {
    throw refused("HTTP Path is set but Transport is Binary: nothing would use it.");
  }
  if (!PLAIN_PATH.test(path) || path.split("/").some((part) => part === "." || part === "..")) {
    throw refused(
      "HTTP Path takes a plain path without its first slash, such as cliservice: letters, digits, ., _, ~ and -, its parts joined by /, and no . or .. part.",
    );
  }
  return path;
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
