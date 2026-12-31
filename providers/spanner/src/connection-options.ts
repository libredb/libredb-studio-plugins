/**
 * The connection's fields as the client dials them. A connection reaches Google Cloud with a credential, or an
 * emulator without one; `access` is one of the two, so nothing behind this module can hold a credential and a typed
 * address together. Everything a connection is refused for is refused here, before a socket exists, and no refusal
 * repeats a credential.
 */
import type { ConnectionFieldValues } from "@libredb/provider-sdk/calls";
import { validateHost, validatePort } from "@libredb/provider-sdk/net";
import { configError } from "./errors";
import { CREDENTIAL_SENTENCES, type GoogleCredentials, parseGoogleCredential } from "./google-credentials";

/** The dialect of a database: GoogleSQL, or PostgreSQL's. */
export type Dialect = "g" | "p";

const DIALECTS: Readonly<Record<string, Dialect>> = Object.freeze({ spanner: "g", spannerpg: "p" });

export type ConnectionAccess =
  | { readonly kind: "google"; readonly credentials: GoogleCredentials }
  | { readonly kind: "emulator"; readonly host: string; readonly port: number };

export interface ConnectionOptions {
  readonly dialect: Dialect;
  readonly access: ConnectionAccess;
  /** The database's ID, as it was typed. */
  readonly database: string;
  /** Its full name, `projects/<project>/instances/<instance>/databases/<database>`. */
  readonly databaseName: string;
  /** The role every session is made with, for fine-grained access. */
  readonly role: string | undefined;
}

const EMULATOR_PORT = 9010;

const GOOGLE_PROJECT = /^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|(?!.*\.\.)[a-z0-9][a-z0-9.-]{0,61}:[a-z][a-z0-9-]{0,62})$/;
const EMULATOR_PROJECT = /^(?!.*\.\.)[a-z0-9][a-z0-9.:-]{0,63}$/;
const INSTANCE = /^[a-z][a-z0-9-]{0,62}[a-z0-9]$/;
const DATABASE = /^[a-z][a-z0-9_-]{0,28}[a-z0-9]$/;
const ROLE = /^[A-Za-z][A-Za-z0-9_]{0,127}$/;

export const OPTION_SENTENCES = Object.freeze({
  unknownWay: "This way to connect is not known. Nothing was sent.",
  projectMissing: "Project ID is required. Nothing was sent.",
  projectForm:
    "Project ID must be 6 to 30 lower-case letters, digits or hyphens, beginning with a letter and not ending in a hyphen. Nothing was sent.",
  emulatorProjectForm:
    "Project ID must be at most 64 lower-case letters, digits, dots, colons or hyphens. Nothing was sent.",
  instanceMissing: "Instance ID is required. Nothing was sent.",
  instanceForm:
    "Instance ID must be 2 to 64 lower-case letters, digits or hyphens, beginning with a letter and not ending in a hyphen. Nothing was sent.",
  databaseMissing: "Database ID is required. Nothing was sent.",
  databaseForm:
    "Database ID must be 2 to 30 lower-case letters, digits, underscores or hyphens, beginning with a letter and ending in a letter or a digit. Nothing was sent.",
  roleForm: "Database role must be a letter, then at most 127 letters, digits or underscores. Nothing was sent.",
  emulatorWithCredential:
    "An emulator takes no sign-in, and this connection holds a credential. Clear it, or choose Google Cloud. Nothing was sent.",
  googleWithAddress:
    "Google Cloud is reached at Google's own address. Clear Emulator host and Port, or choose Emulator. Nothing was sent.",
  hostMissing: "Emulator host is required. Nothing was sent.",
});
const S = OPTION_SENTENCES;

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const isSet = (value: unknown): boolean => value !== undefined && value !== null && value !== "";

function required(value: unknown, missing: string, form: RegExp, refusal: string): string {
  const given = text(value);
  if (given === "") throw configError(missing);
  if (!form.test(given)) throw configError(refusal);
  return given;
}

function accessOf({ authMethod, password, host, port }: ConnectionFieldValues): ConnectionAccess {
  const way = isSet(authMethod) ? authMethod : "google";
  if (way === "emulator") {
    if (isSet(password)) throw configError(S.emulatorWithCredential);
    if (!isSet(host)) throw configError(S.hostMissing);
    const refuse = (reason: string) => configError(`${reason}. Nothing was sent.`);
    return {
      kind: "emulator",
      host: validateHost(host, refuse).replace(/^\[(.*)\]$/, "$1"),
      port: validatePort(isSet(port) ? port : EMULATOR_PORT, refuse),
    };
  }
  if (way !== "google") throw configError(S.unknownWay);
  if (isSet(host) || isSet(port)) throw configError(S.googleWithAddress);
  if (text(password).trim() === "") throw configError(CREDENTIAL_SENTENCES.missing);
  return { kind: "google", credentials: parseGoogleCredential(text(password)) };
}

export function readConnectionOptions(engine: string, fields: ConnectionFieldValues): ConnectionOptions {
  const dialect = DIALECTS[engine];
  if (dialect === undefined) throw new Error(`The package serves no engine ${engine}.`);
  const access = accessOf(fields);
  const google = access.kind === "google";
  const project = required(
    fields.project,
    S.projectMissing,
    google ? GOOGLE_PROJECT : EMULATOR_PROJECT,
    google ? S.projectForm : S.emulatorProjectForm,
  );
  const instance = required(fields.instance, S.instanceMissing, INSTANCE, S.instanceForm);
  const database = required(fields.database, S.databaseMissing, DATABASE, S.databaseForm);
  const role = text(fields.role);
  if (role !== "" && !ROLE.test(role)) throw configError(S.roleForm);
  return {
    dialect,
    access,
    database,
    databaseName: `projects/${project}/instances/${instance}/databases/${database}`,
    role: role === "" ? undefined : role,
  };
}
