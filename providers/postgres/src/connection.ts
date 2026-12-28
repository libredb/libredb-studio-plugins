/**
 * The pool an open is handed, as `pg` takes it: the endpoint read from the connection's fields or its connection
 * string, the pool size and the statement timeout from the open's settings, the TLS options from its TLS mode and the
 * SSH tunnel's far end, and the socket every connection of the pool dials through. The legacy provider's
 * `buildPoolConfig`, `tunnelledServerName` and `buildSSLConfig` (src/lib/db/providers/sql/postgres.ts at 704cd08d5),
 * and the SQL base's cloud-host rule (`shouldEnableSSL`, src/lib/db/providers/sql/sql-base.ts at 704cd08d5), over the
 * `OpenContext` in place of the connection object and the base provider's options.
 *
 * EVERY SOCKET DIALS THROUGH THE EGRESS SERVICE. `pg` builds a connection's socket from its documented `stream`
 * option when it is handed one, a function it calls with the connection's configuration (`Connection`'s constructor
 * in pg's lib/connection.js), and dials it with `stream.connect(port, host)`, or `stream.connect(path)` for a host
 * that names a Unix socket directory (`Client.connect` in pg's lib/client.js); TLS then wraps that very socket
 * (`tls.connect({ socket })`). So every pool here is handed a stream that answers an `EgressSocket`, a `net.Socket`
 * whose `connect(port, host)` dials with the lookup the open's egress service answers for the host
 * (`ctx.socketEgress.lookup(host)`), and whose `connect(path)` is refused, naming the path: a Unix socket is a local
 * file no egress rule admits. The wire-protocol cancel dials its own socket the same way (`egressDial`). An open
 * handed no service dials nothing: it is refused by name (`POSTGRES_NO_EGRESS_SERVICE`) before any socket exists.
 *
 * A REFUSAL OF THE SERVICE IS STUDIO'S OWN ANSWER. `pg` reports a socket's error as the connect's failure, so the
 * socket records each refusal of the service on the session's dial record (`DialRecord`), and the session's connect
 * passes the recorded refusal on as the very object the service raised. The one error of an answered lookup that is
 * not recorded is the resolver's own (`syscall === "getaddrinfo"`, which `dns.lookup` sets on every failure and Bun
 * sets too): a name no resolver answers is a server that could not be reached.
 *
 * Through an SSH tunnel the socket dials the local forward the host wrote into `host` and `port`; `pg` hands its `ssl`
 * options to node:tls beside the host it dials, so the server name sent and the name the certificate is checked
 * against are the tunnel's far end (`ctx.tunnelFarEnd`), never the local forward.
 */
import * as net from "node:net";
import type {
  ConnectionFieldValue,
  OpenContext,
  PoolSettings,
  SocketEgress,
  TlsSettings,
} from "@libredb/provider-sdk/calls";
import { tlsIdentityOptions } from "@libredb/provider-sdk/net";
import type { PoolConfig } from "pg";
import { parse } from "pg-connection-string";
import { DatabaseConfigError } from "./errors";
import type { PgCancelDial } from "./wire-cancel";

/** PostgreSQL's port where the connection names none, as the legacy provider defaulted it. */
export const POSTGRES_DEFAULT_PORT = 5432;

/**
 * The pool of a session whose open states none (`OpenContext.pool`): Studio's pool defaults, which the legacy
 * provider's base class took where its options named none (src/lib/db/types.ts at 704cd08d5, `DEFAULT_POOL_CONFIG`).
 */
export const POSTGRES_DEFAULT_POOL: PoolSettings = { min: 2, max: 10, idleTimeout: 30_000, acquireTimeout: 60_000 };

/**
 * The statement timeout of a session whose open names none (`OpenContext.statementTimeoutMs`): Studio's default query
 * timeout, which the legacy provider's base class took where its options named none (src/lib/db/types.ts at
 * 704cd08d5, `DEFAULT_QUERY_TIMEOUT`).
 */
export const POSTGRES_DEFAULT_STATEMENT_TIMEOUT_MS = 60_000;

/** The `application_name` every session announces, which the active-sessions panel reads to name Studio's own. */
export const STUDIO_APPLICATION_NAME = "libredb-studio";

/** The refusal of an open handed no egress service: no socket is opened without the lookup Studio's rule answers. */
export const POSTGRES_NO_EGRESS_SERVICE =
  "This connection was handed no egress service, so PostgreSQL is not dialled: Studio's host hands one on every call.";

/**
 * Why a connection that holds a connection string is refused through an SSH tunnel: the string names the server's
 * address, which the driver would dial past the tunnel, while the tunnel forwards to Host and Port.
 */
export const CONNECTION_STRING_BESIDE_TUNNEL =
  "This connection names its server twice: in Host and Port, which the SSH tunnel forwards to, and in its " +
  "connection string, which would be dialled past the tunnel. Remove the connection string, or turn the tunnel off.";

/** Why a connection string that names a certificate or key file with `parameter`, as written, is refused. */
export const certificateFileParameterRefused = (parameter: string): string =>
  `The connection string names a file with ${parameter}, which Studio does not open. Remove ${parameter} from the ` +
  "connection string and paste the certificate or key into the connection's SSL / TLS settings instead.";

/**
 * Why a connection string that states its own TLS with `parameter`, as written, is refused beside the TLS `mode` the
 * connection's SSL / TLS settings choose.
 */
export const connectionStringTLSBesideMode = (parameter: string, mode: string): string =>
  `The connection string sets TLS with ${parameter}, and the connection's SSL / TLS settings choose "${mode}". ` +
  `Remove ${parameter} from the connection string, or set SSL / TLS to disable so the connection string decides.`;

/**
 * Why a connection on fields that states no user is refused: `pg` would take the process's own (`PGUSER`, then the
 * system's).
 */
export const POSTGRES_NO_USER =
  "This PostgreSQL connection states no user. Enter the user in the connection's User field.";

/** Why a connection string that names no user is refused; the connection's fields are not read beside a string. */
export const POSTGRES_STRING_NO_USER =
  "This PostgreSQL connection string names no user. A connection string is read on its own, so name the user in it, " +
  "as postgresql://user@host/database.";

/** Why a connection string that names no host is refused: `pg` would take the process's own (`PGHOST`). */
export const POSTGRES_NO_HOST = "This PostgreSQL connection string names no host. Name the server's host in it.";

/**
 * Why a connection on fields that states no password is refused when the server asks for one: `pg` would take the
 * process's own (`PGPASSWORD`, then the `.pgpass` file).
 */
export const POSTGRES_PASSWORD_NOT_STATED =
  "The PostgreSQL server asks for a password, and this connection states none. Enter the password in the " +
  "connection's Password field.";

/** Why a connection string that states no password is refused when the server asks for one. */
export const POSTGRES_STRING_PASSWORD_NOT_STATED =
  "The PostgreSQL server asks for a password, and the connection string states none. A connection string is read on " +
  "its own, so name the password in it, as postgresql://user:password@host/database.";

/** Why `pg` is not let open the Unix socket at `path`: a local file is no address the egress service admits. */
export const unixSocketRefused = (path: string): string =>
  `PostgreSQL is dialled over TCP through Studio's egress service only, so the Unix socket ${path} is not opened. ` +
  "Name the server's host and port instead.";

/**
 * The words a cloud host's name holds, on which a connection that states no TLS mode encrypts without a check: the SQL
 * base's rule (`shouldEnableSSL`).
 */
const CLOUD_HOST_WORDS = ["supabase", "render", "neon", "planetscale", "aws", "azure", "gcp", "cloud"];

/** What a PostgreSQL connection names, every field read and checked. */
export interface PostgresEndpoint {
  /** The connection string, which then names the server, its credential and its database itself. */
  readonly connectionString?: string;
  readonly host?: string;
  readonly port?: number;
  readonly user?: string;
  readonly password?: string;
  readonly database?: string;
}

/** A text field's value, or undefined where the connection does not set it; any other type is refused by name. */
function textField(
  connection: OpenContext["connection"],
  name: "host" | "user" | "password" | "database" | "connectionString",
): string | undefined {
  const value: ConnectionFieldValue | undefined = connection[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new DatabaseConfigError(`The PostgreSQL connection's ${name} is not text`);
  return value;
}

/** The port field's value, or undefined where the connection does not set it; any other type is refused by name. */
function portField(connection: OpenContext["connection"]): number | undefined {
  const value = connection.port;
  if (value === undefined) return undefined;
  if (typeof value !== "number") throw new DatabaseConfigError("The PostgreSQL connection's port is not a number");
  return value;
}

/**
 * The endpoint the connection names. A connection string names the server itself, so a host is required only beside
 * none, as the legacy provider's `validate` read it; an empty string names none. No database is not a mistake: the
 * session then opens the maintenance database (`opensMaintenanceDatabase`).
 *
 * @throws {DatabaseConfigError} In the legacy provider's words, when a connection with no string names no host, and
 *   naming the field, when a field holds a value of the wrong type.
 */
export function readEndpoint(connection: OpenContext["connection"]): PostgresEndpoint {
  const connectionString = textField(connection, "connectionString");
  const host = textField(connection, "host");
  if (!connectionString && !host) throw new DatabaseConfigError("Host is required for PostgreSQL");
  const port = portField(connection);
  const user = textField(connection, "user");
  const password = textField(connection, "password");
  const database = textField(connection, "database");
  return {
    ...(connectionString ? { connectionString } : {}),
    ...(host === undefined ? {} : { host }),
    ...(port === undefined ? {} : { port }),
    ...(user === undefined ? {} : { user }),
    ...(password === undefined ? {} : { password }),
    ...(database === undefined ? {} : { database }),
  };
}

/**
 * Whether the session opens the maintenance database: a connection on discrete fields that names no database, which
 * the legacy provider served as the whole server (#1530). A connection string never does: it names its own.
 */
export function opensMaintenanceDatabase(endpoint: PostgresEndpoint): boolean {
  return !endpoint.connectionString && !endpoint.database;
}

/**
 * Refuses a connection string `pg` would not be handed as it stands, before `pg` is handed anything: beside an SSH
 * tunnel, in the legacy provider's words, since `pg` dials the address a string names, so it would reach the server
 * past the tunnel (the host sets the far end only when it opened the tunnel); and one that names a certificate or key
 * file (`CERTIFICATE_FILE_PARAMETERS`), by the parameter as written, since TLS material is set in the connection's
 * SSL / TLS settings; and, where those settings choose a mode that encrypts, one that states its own TLS
 * (`TLS_PARAMETERS`).
 *
 * @throws {DatabaseConfigError} `CONNECTION_STRING_BESIDE_TUNNEL`, `certificateFileParameterRefused` or
 *   `connectionStringTLSBesideMode`.
 */
export function assertConnectionStringAdmitted(
  ctx: Pick<OpenContext, "tunnelFarEnd" | "tls">,
  endpoint: PostgresEndpoint,
): void {
  if (endpoint.connectionString === undefined) return;
  if (ctx.tunnelFarEnd !== undefined) throw new DatabaseConfigError(CONNECTION_STRING_BESIDE_TUNNEL);
  const names = connectionStringParameterNames(endpoint.connectionString);
  const file = names.find((name) => CERTIFICATE_FILE_PARAMETERS.has(name.toLowerCase()));
  if (file !== undefined) throw new DatabaseConfigError(certificateFileParameterRefused(file));
  if (ctx.tls === undefined || ctx.tls.mode === "disable") return;
  const tls = names.find((name) => TLS_PARAMETERS.has(name.toLowerCase()));
  if (tls !== undefined) throw new DatabaseConfigError(connectionStringTLSBesideMode(tls, ctx.tls.mode));
}

/**
 * The parameters by which a connection string states its own TLS, in lower case: `sslmode` and `ssl`, which
 * pg-connection-string reads into an `ssl` that `pg` lays over the one the connection's SSL / TLS settings hand it
 * (`sslmode` replaces it whole, measured with pg-connection-string 2.14.1: `sslmode=require` drops the settings' CA),
 * and `sslnegotiation`, whose `direct` sets `ssl: true` in place of the settings' options. Beside a mode the settings
 * choose that encrypts, a string that states one is refused; where they choose none, or disable, the string's TLS
 * decides.
 */
const TLS_PARAMETERS: ReadonlySet<string> = new Set(["sslmode", "ssl", "sslnegotiation"]);

/**
 * The parameters by which a connection string names a certificate or key file, which pg-connection-string opens with
 * `readFileSync` while it parses the string (`parse` in its index.js), in lower case. A connection's TLS material is
 * the PEM text its SSL / TLS settings hold, so a string naming one of these is refused, in any letter case.
 */
const CERTIFICATE_FILE_PARAMETERS: ReadonlySet<string> = new Set(["sslrootcert", "sslcert", "sslkey"]);

/**
 * The query parameter names of `connectionString`, each as written, read as pg-connection-string's `parse` reads them
 * (its index.js, 2.14.1): a string that starts with `/` names a socket directory and has none; a space or a broken
 * percent escape is first encoded; the URL is read against `postgres://base`, and once more with a placeholder host
 * where an empty host (`@/`) fails. `parse` itself is never called, since it opens the files the string names. A
 * string neither reading accepts has none here: `parse` throws on it before it opens anything.
 */
function connectionStringParameterNames(connectionString: string): readonly string[] {
  if (connectionString.charAt(0) === "/") return [];
  const text = / |%[^a-f0-9]|%[a-f0-9][^a-f0-9]/i.test(connectionString)
    ? encodeURI(connectionString).replace(/%25(\d\d)/g, "%$1")
    : connectionString;
  const base = "postgres://base";
  const retry = text.replace("@/", "@___DUMMY___/");
  const readable = URL.canParse(text, base) ? text : URL.canParse(retry, base) ? retry : null;
  return readable === null ? [] : [...new URL(readable, base).searchParams.keys()];
}

/** A host without the brackets an IPv6 literal is written in; any other host unchanged. */
export function unbracketed(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/**
 * Through an SSH tunnel, the server name `pg` sends and the check of the server's certificate, both for the tunnel's
 * far end: `pg` hands its `ssl` options to node:tls beside the host it dials, which through a tunnel is the local
 * forward the host wrote into `host`, so without them the certificate would be checked against the forward. Directly,
 * nothing: `pg` sends the host it dials as the server name and node:tls checks the certificate against it.
 *
 * @throws {DatabaseConfigError} When the tunnel's far end names no host, so there is no name to check against.
 */
function tunnelledServerName(
  ctx: Pick<OpenContext, "tunnelFarEnd">,
): ReturnType<typeof tlsIdentityOptions> | Record<string, never> {
  const farEnd = ctx.tunnelFarEnd;
  if (farEnd === undefined) return {};
  if (farEnd.host === "") {
    throw new DatabaseConfigError(
      "The SSH tunnel's far end names no host, so there is no name to check the server's certificate against.",
    );
  }
  return tlsIdentityOptions(unbracketed(farEnd.host));
}

/**
 * The TLS options of the legacy provider's mode table, read from the open's TLS mode, or, where it states none, the SQL
 * base's cloud-host rule over the server Studio means (the tunnel's far end through a tunnel, since `host` is then its
 * local forward).
 *
 * | TLS mode | options |
 * |---|---|
 * | none stated, a cloud host | `rejectUnauthorized: false` |
 * | none stated, any other host | none: a connection string's own TLS where it states one, no TLS otherwise (`postgresPoolConfig`) |
 * | `disable` | `false`: no TLS |
 * | `require` | `rejectUnauthorized: false` |
 * | `verify-ca`, `verify-system`, `verify-full` | `rejectUnauthorized: true` |
 *
 * Every mode except `require` verifies (D26): `verify-system` checks the chain against the trust store the runtime
 * already has (no `ca` is set, so the runtime's bundled roots decide), while `verify-ca` and `verify-full` check it
 * against the CA the connection carries. A CA, a client certificate and a client key the connection carries are handed
 * on as they are, and through a tunnel the server name and its check name the far end (`tunnelledServerName`).
 *
 * @throws {DatabaseConfigError} From `tunnelledServerName`.
 */
export function sslOptions(
  ctx: Pick<OpenContext, "tls" | "tunnelFarEnd">,
  endpoint: PostgresEndpoint,
): PoolConfig["ssl"] {
  const tls: TlsSettings | undefined = ctx.tls;
  if (tls !== undefined) {
    if (tls.mode === "disable") return false;
    const ssl: Record<string, unknown> = { rejectUnauthorized: tls.mode !== "require" };
    if (tls.caCert) ssl.ca = tls.caCert;
    if (tls.clientCert) ssl.cert = tls.clientCert;
    if (tls.clientKey) ssl.key = tls.clientKey;
    return { ...ssl, ...tunnelledServerName(ctx) } as PoolConfig["ssl"];
  }
  const server = (ctx.tunnelFarEnd?.host ?? endpoint.host ?? "").toLowerCase();
  if (CLOUD_HOST_WORDS.some((word) => server.includes(word))) {
    return { rejectUnauthorized: false, ...tunnelledServerName(ctx) };
  }
  return undefined;
}

/** The egress service's refusal a dial recorded, held so the session passes on the very object. */
export interface DialRecord {
  refusal?: { readonly error: unknown };
}

/** The lookup a socket takes: the service's own type. */
export type EgressLookup = ReturnType<SocketEgress["lookup"]>;

/**
 * The open's egress service, refused by name when the open was handed none, before anything is dialled.
 *
 * @throws {DatabaseConfigError} When the open carries no egress service.
 */
export function requireEgress(service: SocketEgress | undefined): SocketEgress {
  if (service === undefined) throw new DatabaseConfigError(POSTGRES_NO_EGRESS_SERVICE);
  return service;
}

/** Whether a lookup's error is the resolver's own failure (`dns.lookup` sets `syscall: "getaddrinfo"`). */
function isResolverError(error: Error): boolean {
  return (error as { syscall?: unknown }).syscall === "getaddrinfo";
}

/**
 * The lookup the socket that dials `host` takes, from `service`, every refusal of the service recorded on `record`.
 *
 * @throws The service's own refusal of a literal address, as the very object, recorded first.
 */
export function egressLookup(service: SocketEgress, host: string, record: DialRecord): EgressLookup {
  let answered: EgressLookup;
  try {
    answered = service.lookup(host);
  } catch (error) {
    record.refusal = { error };
    throw error;
  }
  return ((hostname: string, options: unknown, callback: (error: Error | null, ...rest: unknown[]) => void) =>
    (answered as (...args: unknown[]) => void)(hostname, options, (error: Error | null, ...rest: unknown[]) => {
      if (error && !isResolverError(error)) record.refusal = { error };
      callback(error, ...rest);
    })) as EgressLookup;
}

/**
 * The socket `pg` dials a connection with: a `net.Socket` whose `connect(port, host)` dials with the lookup `lookupOf`
 * answers for that host, and whose `connect(path)`, the form `pg` uses for a Unix socket, is refused naming the path.
 * `pg`'s own dial and its own name resolution are never used.
 *
 * A host the service refuses outright (`lookupOf` throws) and a socket path are answered alike: the socket is never
 * connected and is destroyed with the refusal on the next tick, after `pg` has attached its listeners, so `pg` meets it
 * as it meets any socket that failed to connect.
 */
export class EgressSocket extends net.Socket {
  readonly #lookupOf: (host: string) => EgressLookup;

  constructor(lookupOf: (host: string) => EgressLookup) {
    super();
    this.#lookupOf = lookupOf;
  }

  /** Dials `port` on `host` through the egress lookup; any other form of the call is a socket path, refused. */
  public override connect(...args: unknown[]): this {
    const [port, host] = args;
    if (typeof port !== "number" || typeof host !== "string") {
      return this.refuse(new Error(unixSocketRefused(String(port))));
    }
    let lookup: EgressLookup;
    try {
      lookup = this.#lookupOf(host);
    } catch (error) {
      return this.refuse(error instanceof Error ? error : new Error(String(error)));
    }
    return super.connect({ port, host, lookup });
  }

  /** Destroys the never-connected socket with `error` on the next tick, once its listeners are attached. */
  private refuse(error: Error): this {
    process.nextTick(() => this.destroy(error));
    return this;
  }
}

/** The dial the wire-protocol cancel opens its socket with: an `EgressSocket` over the same lookup source. */
export function egressDial(lookupOf: (host: string) => EgressLookup): PgCancelDial {
  return (port, host) => new EgressSocket(lookupOf).connect(port, host);
}

/** What the pool's configuration is built from. */
export interface PostgresPoolInput {
  readonly ctx: Pick<OpenContext, "tls" | "tunnelFarEnd" | "pool" | "statementTimeoutMs">;
  readonly endpoint: PostgresEndpoint;
  /** The database the pool opens: the connection's own, or the maintenance database where it names none. */
  readonly database: string | undefined;
  /** The lookup source of every socket: the open's egress service, its refusals recorded. */
  readonly lookupOf: (host: string) => EgressLookup;
}

/** The password of a connection that states none: refused when the server asks for one, never looked up. */
function passwordNotStated(): never {
  throw new DatabaseConfigError(POSTGRES_PASSWORD_NOT_STATED);
}

/** The password function of a connection string that states none: refused, in the string's words, when asked for. */
function stringPasswordNotStated(): never {
  throw new DatabaseConfigError(POSTGRES_STRING_PASSWORD_NOT_STATED);
}

/**
 * The parameters of a connection string that reach `pg`, beside the address, the user, the password and the database
 * read on their own: the connection parameters `pg`'s `ConnectionParameters` reads from a string (lib/connection-
 * parameters.js, 8.23.1), which is all a string reached when `pg` was handed it whole. Any other parameter, a pool or
 * socket option such as `max`, `idleTimeoutMillis`, `stream` or `log` among them, is not handed on, as `pg` read none of
 * them from a string, so the pool and its socket stay as Studio sets them.
 */
const STRING_CONNECTION_PARAMETERS: ReadonlySet<string> = new Set([
  "binary",
  "options",
  "ssl",
  "sslnegotiation",
  "client_encoding",
  "replication",
  "application_name",
  "fallback_application_name",
  "statement_timeout",
  "lock_timeout",
  "idle_in_transaction_session_timeout",
  "query_timeout",
]);

/**
 * The pool's configuration: the pool size and timeouts from the open's settings (Studio's defaults where it states
 * none), the statement timeout (`OpenContext.statementTimeoutMs`, kept as every statement's server-side timeout as the
 * legacy provider's query timeout was), Studio's application name, the TLS options of the mode table, the stream every
 * socket dials through, then the endpoint: the connection's own fields, 5432 where it names no port, or what its
 * connection string states, read by pg-connection-string's `parse` as `pg` reads it, each member laid over the rest as
 * `pg` lays them (`ConnectionParameters` in pg's lib/connection-parameters.js).
 *
 * THE CREDENTIALS, THE ADDRESS AND TLS ARE STATED. `pg` reads a value it is handed empty from the process instead
 * (`PGUSER` and the system's user, `PGPASSWORD` and the `.pgpass` file, `PGDATABASE`, `PGHOST`, `PGPORT`, `PGSSLMODE`),
 * so the pool is handed each one:
 * a connection that states no user, and a connection string that names no host, are refused by name; the port is
 * 5432 where the connection names none; the database is the user's name where it names none, as `pg` takes it with no
 * environment; TLS is off (`false`) where neither the mode table nor the string states it; and the password of a
 * connection that states none is a function `pg` calls only when the server asks for one, which refuses by name, so a
 * server that asks for none is signed in to. `parse` is called only after `assertConnectionStringAdmitted`, since it
 * opens the files a string's certificate parameters name.
 *
 * Five connection settings are not handed here, so where the connection does not state them they follow the
 * environment Studio is started with, as the operator configures it: the startup options (`PGOPTIONS`), replication
 * (`PGREPLICATION`), binary transfer (`PGBINARY`), the client encoding (`PGCLIENT_ENCODING`) and the TLS negotiation
 * (`PGSSLNEGOTIATION`), each read by `ConnectionParameters`.
 *
 * @throws {DatabaseConfigError} From `sslOptions`, and `POSTGRES_NO_USER`, `POSTGRES_STRING_NO_USER` or
 *   `POSTGRES_NO_HOST`.
 */
export function postgresPoolConfig(input: PostgresPoolInput): PoolConfig {
  const { ctx, endpoint } = input;
  const pool = ctx.pool ?? POSTGRES_DEFAULT_POOL;
  // The user, password, host, port, database and TLS are laid over this below, each from the connection; the five
  // settings the docblock names are left to `pg`, which reads them from Studio's environment where none is stated.
  const base: PoolConfig = {
    min: pool.min,
    max: pool.max,
    idleTimeoutMillis: pool.idleTimeout,
    connectionTimeoutMillis: pool.acquireTimeout,
    statement_timeout: ctx.statementTimeoutMs ?? POSTGRES_DEFAULT_STATEMENT_TIMEOUT_MS,
    application_name: STUDIO_APPLICATION_NAME,
    ssl: sslOptions(ctx, endpoint) ?? false,
    stream: () => new EgressSocket(input.lookupOf),
  };

  if (endpoint.connectionString !== undefined) {
    const { host, port, user, password, database, ...parsed } = parse(endpoint.connectionString);
    if (!host) throw new DatabaseConfigError(POSTGRES_NO_HOST);
    if (!user) throw new DatabaseConfigError(POSTGRES_STRING_NO_USER);
    const stated = Object.fromEntries(
      Object.entries(parsed).filter(([name, value]) => STRING_CONNECTION_PARAMETERS.has(name) && value !== undefined),
    );
    return {
      ...base,
      ...stated,
      host,
      port: port ? Number(port) : POSTGRES_DEFAULT_PORT,
      user,
      password: password || stringPasswordNotStated,
      database: database || user,
    };
  }

  if (!endpoint.user) throw new DatabaseConfigError(POSTGRES_NO_USER);
  return {
    ...base,
    host: endpoint.host,
    port: endpoint.port ?? POSTGRES_DEFAULT_PORT,
    user: endpoint.user,
    password: endpoint.password || passwordNotStated,
    database: input.database || endpoint.user,
  };
}
