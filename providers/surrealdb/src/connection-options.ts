/**
 * The connection's fields as the client dials them: the address, its TLS, what every request signs in with, and where a
 * statement runs that names no other place. Everything a connection is refused for is refused here, before a channel
 * exists, and no refusal repeats a password or a token.
 *
 * A connection sent to Studio's API arrives as the caller wrote it, so each field is checked for its type first. The
 * endpoint rule and the TLS panel are the SDK's gRPC entry's, which imports grpc-js, so this module sits on the
 * driver's side of the package's lazy boundary and only `wire.ts` imports it as a value.
 */
import type { OpenContext } from "@libredb/provider-sdk/calls";
import {
  type GrpcConfigWords,
  type GrpcTlsOptions,
  grpcEndpointHost,
  grpcTarget,
  grpcTlsIdentity,
  readGrpcTlsPanel,
} from "@libredb/provider-sdk/grpc";
import { validatePort } from "@libredb/provider-sdk/net";
import { type EgressLookupSource, egressLookupSource } from "./egress";
import { configError, wrongType } from "./errors";
import { headerScope, type Scope, shownName } from "./names";
import { plaintextRefusal } from "./plaintext";
import { secretForms } from "./server-text";
import { tokenScope } from "./token-scope";

const DEFAULT_PORT = 8000;

/** The name a certificate's address is checked under, which no certificate holds: a server name cannot be an address. */
const IP_SERVER_NAME = "surrealdb.invalid";

/** The kinds of sign-in, as the dialog's select writes them. */
const SIGN_INS = ["root", "namespace", "database", "token"] as const;
export type SignIn = (typeof SIGN_INS)[number];

export interface ConnectionOptions {
  /** `dns:<host>:<port>` of what is dialled: the local forward under a tunnel. */
  readonly target: string;
  readonly lookup: EgressLookupSource;
  readonly tls?: GrpcTlsOptions;
  /** What each call signs in with. */
  readonly headers: Readonly<Record<string, string>>;
  /** Where a statement runs that begins with no USE. */
  readonly scope: Scope;
  /** What the sign-in is held to: nothing for the root level, a namespace, or a database of one. */
  readonly heldTo: Scope;
  readonly signIn: SignIn;
  /** The name a password signs in with; empty for a token. */
  readonly user: string;
  /** Every form of the password or the token a server's text is searched for before it is quoted. */
  readonly secretForms: readonly string[];
}

/** What the options are read from. */
export type ConnectionInput = Pick<OpenContext, "connection" | "tls" | "tunnelFarEnd" | "socketEgress">;

const WORDS: GrpcConfigWords = { engine: "SurrealDB", refuse: configError, wrongType };

const USER_MISSING = "User is required for this Sign-in. Nothing was sent.";
const USER_FORM =
  "User must not hold a colon, which ends the name in the sign-in, or a control character. Nothing was sent.";
const TOKEN_USER = "A token needs no User. Clear the field. Nothing was sent.";
const TOKEN_FORM =
  "The token holds a character no request header carries. Paste it without line ends. Nothing was sent.";
const TOKEN = /^[\x21-\x7e]+$/;

function optionalText(value: unknown, field: string): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw wrongType(field, "text");
  return value;
}

function signInOf(value: unknown): SignIn {
  const named = optionalText(value, "signIn");
  const found = named === "" ? "root" : SIGN_INS.find((each) => each === named);
  if (found === undefined) throw wrongType("signIn", "root, namespace, database or token");
  return found;
}

/** The names of the dialog, and a missing one refused where the sign-in or the database needs it. */
function namesOf(signIn: SignIn, namespace: string, database: string): Scope {
  if (signIn === "database" && database === "") {
    throw configError("Database is required for a database user. Nothing was sent.");
  }
  if (namespace === "") {
    if (signIn === "namespace" || signIn === "database") {
      throw configError(`Namespace is required for a ${signIn} user. Nothing was sent.`);
    }
    if (database !== "") throw configError("Database needs the Namespace it is in. Nothing was sent.");
  }
  return headerScope({ namespace: namespace || undefined, database: database || undefined }, configError);
}

/** The place a token is for, where the dialog names no other. */
function tokenPlaces(token: string, named: Scope): Pick<ConnectionOptions, "scope" | "heldTo"> {
  const heldTo = headerScope(tokenScope(token), configError);
  const { namespace, database } = heldTo;
  if (namespace === undefined) return { scope: named, heldTo };
  const differs =
    (named.namespace !== undefined && named.namespace !== namespace) ||
    (database !== undefined && named.database !== undefined && named.database !== database);
  if (differs) {
    const place =
      database === undefined
        ? `the namespace ${shownName(namespace)}`
        : `the database ${shownName(database)} of ${shownName(namespace)}`;
    throw configError(
      `This token belongs to ${place}. Clear Namespace and Database, or use another token. Nothing was sent.`,
    );
  }
  return { scope: { namespace, database: database ?? named.database }, heldTo };
}

type Credential = Pick<ConnectionOptions, "headers" | "scope" | "heldTo" | "user"> & {
  readonly secrets: readonly string[];
};

function credentialOf(signIn: SignIn, user: string, password: string, named: Scope): Credential {
  if (signIn === "token") {
    if (password === "") throw configError("Token is required. Nothing was sent.");
    if (user !== "") throw configError(TOKEN_USER);
    if (!TOKEN.test(password)) throw configError(TOKEN_FORM);
    return {
      headers: { authorization: `Bearer ${password}` },
      ...tokenPlaces(password, named),
      user,
      secrets: [password],
    };
  }
  if (user === "") throw configError(USER_MISSING);
  if (/[:\p{Cc}]/u.test(user)) throw configError(USER_FORM);
  if (password === "") throw configError("Password is required. Nothing was sent.");
  const basic = Buffer.from(`${user}:${password}`, "utf8").toString("base64");
  const { namespace, database } = named;
  const level = {
    root: {},
    namespace: { namespace },
    database: { namespace, database },
  }[signIn];
  return {
    headers: {
      authorization: `Basic ${basic}`,
      ...(level.namespace === undefined ? {} : { "surreal-auth-ns": level.namespace }),
      ...("database" in level && level.database !== undefined ? { "surreal-auth-db": level.database } : {}),
    },
    scope: named,
    heldTo: level,
    user,
    secrets: [password, basic],
  };
}

/** The options of one open, or the refusal of its connection. */
export function readConnectionOptions(input: ConnectionInput): ConnectionOptions {
  const { connection, tunnelFarEnd } = input;
  const lookup = egressLookupSource(input.socketEgress);
  const dialled = { host: grpcEndpointHost(connection.host, WORDS), port: connection.port ?? DEFAULT_PORT };
  const named = tunnelFarEnd === undefined ? dialled.host : grpcEndpointHost(tunnelFarEnd.host, WORDS);
  const signIn = signInOf(connection.signIn);
  const names = namesOf(
    signIn,
    optionalText(connection.database, "database"),
    optionalText(connection.schema, "schema"),
  );
  const { secrets, ...credential } = credentialOf(
    signIn,
    optionalText(connection.user, "user"),
    optionalText(connection.password, "password"),
    names,
  );
  const material = readGrpcTlsPanel(input.tls, WORDS);
  const consent = connection.allowInsecureAuth ?? false;
  if (typeof consent !== "boolean") throw wrongType("allowInsecureAuth", "true or false");
  const refusal = plaintextRefusal({
    host: named,
    tunnelled: tunnelFarEnd !== undefined,
    tls: material !== undefined,
    consent,
  });
  if (refusal !== undefined) throw configError(refusal);
  return {
    target: grpcTarget(dialled.host, validatePort(dialled.port, configError)),
    lookup,
    ...(material === undefined ? {} : { tls: grpcTlsIdentity(material, named.replace(/\.$/, ""), IP_SERVER_NAME) }),
    ...credential,
    signIn,
    secretForms: secretForms(secrets),
  };
}
