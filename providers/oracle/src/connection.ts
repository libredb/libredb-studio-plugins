/**
 * The connection an open is handed, as node-oracledb takes it: the connect string read from the connection's fields,
 * the TLS attributes from its TLS mode and PEM material, the pool attributes from the open's settings, and the two
 * refusals made before any socket opens. The legacy provider's `getConnectString`, `buildTLSAttributes`,
 * `assertServerNameCheckable`, `sessionAttributes` and `validate` (src/lib/db/providers/sql/oracle/index.ts at
 * 06446c4c0), over the `OpenContext` in place of the connection object and the base provider's options.
 *
 * THE DRIVER DIALS ON ITS OWN. node-oracledb 26.2.0 in Thin mode resolves the host itself (`dnsPromises.lookup`) and
 * dials it with `net.connect`, and takes no lookup, connector or stream option, so the open's egress service is not
 * read: the session dials as the legacy provider dialled, which read no egress decision either.
 */
import { createPrivateKey, type KeyObject, X509Certificate } from "node:crypto";
import type { ConnectionFieldValue, OpenContext, PoolSettings, TlsSettings } from "@libredb/provider-sdk/calls";
import type oracledb from "oracledb";
import { readConnectString } from "./connect-string-reading";
import { ConnectionError, DatabaseConfigError } from "./errors";

/** Oracle's port where the connection names none. */
export const ORACLE_DEFAULT_PORT = 1521;

/** The service name dialled first where the connection names neither a service name nor a database. */
export const ORACLE_DEFAULT_SERVICE_NAME = "ORCL";

/**
 * The pool of a session whose open states none (`OpenContext.pool`): Studio's pool defaults, which the legacy
 * provider's base class took where its options named none (src/lib/db/types.ts at 06446c4c0, `DEFAULT_POOL_CONFIG`).
 */
export const ORACLE_DEFAULT_POOL: PoolSettings = { min: 2, max: 10, idleTimeout: 30_000, acquireTimeout: 60_000 };

/** The legacy provider's refusal of a connection that names neither a host nor a connection string. */
const HOST_REQUIRED = "Host is required for Oracle";

/**
 * Why a connection that holds a connection string is refused through an SSH tunnel: the string names the server's
 * address, which the driver would dial past the tunnel, while the tunnel forwards to Host and Port.
 */
const CONNECTION_STRING_BESIDE_TUNNEL =
  "This connection names its server twice: in Host and Port, which the SSH tunnel forwards to, and in its " +
  "connection string, which would be dialled past the tunnel. Remove the connection string, or turn the tunnel off.";

/** The TLS modes that set `sslServerDNMatch`, so the driver checks the server's name as well as the chain. */
const CHECKS_SERVER_NAME: ReadonlySet<TlsSettings["mode"]> = new Set<TlsSettings["mode"]>([
  "verify-system",
  "verify-full",
]);

/**
 * Why a connect string that names a wallet directory is refused: a wallet directory in the connect string is not
 * accepted, since the connection's TLS material is the PEM text of its SSL / TLS settings, handed to the driver as
 * `walletContent` (`sessionAtts.js` reads a directory's `ewallet.pem` only where none is handed).
 */
export const WALLET_DIRECTORY_REFUSED =
  "The connect string names a wallet directory (wallet_location, MY_WALLET_DIRECTORY or WALLET_LOCATION), which " +
  "Studio does not open. Remove it from the connect string and paste the certificate or key into the connection's " +
  "SSL / TLS settings instead.";

/**
 * The refusal of a connect string that asks for token authentication. node-oracledb 26.2.0 reads `TOKEN_AUTH` from a
 * connect string in Thin mode (`_processTokenAuth` in oracledb/lib/oracledb.js): OAUTH reads its token from the file
 * `TOKEN_LOCATION` names, OCI_TOKEN a token and a private key from `~/.oci/db-token`, and the cloud kinds a plugin's
 * identity, all of the machine Studio runs on, and the driver sends what it got to the server the string names.
 */
export const TOKEN_AUTH_REFUSED =
  "The connect string asks for token authentication (TOKEN_AUTH), under which the driver reads a token from a file " +
  "or a cloud identity of the machine Studio runs on and sends it to the server the string names. Remove TOKEN_AUTH " +
  "and its settings from the connect string; the connection signs in with its user and password.";

/** A client certificate is shown with its private key; one alone would leave the server without the certificate. */
const CLIENT_PAIR = "Invalid ssl.clientCert and ssl.clientKey: give both or neither";
/** The SSL / TLS settings hold no passphrase, so a key that needs one is refused as a text that is no key is. */
const CLIENT_KEY = "Invalid ssl.clientKey: expected a PEM private key without a passphrase";
/** Node.js leaves out a client certificate whose key is of another kind, so the server would be shown none. */
const CLIENT_KEY_OF_ANOTHER = "Invalid ssl.clientKey: not the key of the first certificate in ssl.clientCert";
const noCertificates = (field: string): string => `Invalid ${field}: expected PEM certificates`;

/** A certificate in a PEM text, from its BEGIN marker through its END marker; one that lacks its END does not read. */
const PEM_CERTIFICATE = /-----BEGIN (?:X509 )?CERTIFICATE-----[^-]*(?:-----END (?:X509 )?CERTIFICATE-----)?/g;

/** Why a connect string that does not ask for TCPS is refused beside `mode`, a TLS mode that encrypts. */
export const connectStringWithoutTcps = (mode: string): string =>
  `The connect string does not ask for TCPS, and the connection's SSL / TLS settings choose "${mode}", which ` +
  "encrypts. Start the connect string with tcps:// or give each of its addresses (PROTOCOL=TCPS), or choose disable " +
  "under SSL / TLS.";

/**
 * Why a connect string that turns off the check of the server's name is refused beside `mode`, a mode that checks it:
 * a description's entries override the attributes the mode sets (`NetworkSession.getAddress`).
 */
export const nameCheckRelaxedBesideMode = (mode: string): string =>
  "The connect string turns off the check of the server's name (SSL_SERVER_DN_MATCH off, or SSL_ALLOW_WEAK_DN_MATCH " +
  `on), and the connection's SSL / TLS settings choose "${mode}", which checks it. Remove it from the connect ` +
  "string, or choose verify-ca or require under SSL / TLS.";

/**
 * The refusal of a connect string that asks for encryption-only TLS beside a mode that encrypts. node-oracledb 26.2.0
 * reads `USE_EZ_TLS` from a descriptor's SECURITY and, on a TCPS address with no wallet, connects with
 * `rejectUnauthorized: false` and no check of the server's name (ezTLS, `oracledb/lib/thin/sqlnet/ntTcp.js`), while
 * every mode here has the chain checked.
 */
export const encryptionOnlyBesideMode = (mode: string): string =>
  "The connect string asks for encryption-only TLS (USE_EZ_TLS on), under which the driver checks no certificate of " +
  `the server, and the connection's SSL / TLS settings choose "${mode}", which checks it. Remove USE_EZ_TLS from the ` +
  "connect string, or choose disable under SSL / TLS.";

/** Why a service name that holds `character` is refused, `label` the dialog's label of the field that holds it. */
export const connectStringInServiceName = (label: ServiceNameLabel, character: string): string =>
  `${label} holds "${character}", which belongs to a connect string and not to a service name. Write only the service ` +
  "name there.";

/**
 * How the driver reads `connectString` (`readConnectString`), a text it cannot read failing as the session's connect
 * fails on the driver's error, before anything is handed to the driver.
 */
function driverReading(connectString: string): ReturnType<typeof readConnectString> {
  try {
    return readConnectString(connectString);
  } catch (error) {
    throw new ConnectionError(`Failed to connect to Oracle: ${error instanceof Error ? error.message : error}`);
  }
}

/** What an Oracle connection names, every field read and checked. */
export interface OracleEndpoint {
  readonly host?: string;
  readonly port?: number;
  readonly user?: string;
  readonly password?: string;
  readonly database?: string;
  readonly serviceName?: string;
  /** A connect string the user pasted, handed to the driver as it is: an Easy Connect string or a TNS descriptor. */
  readonly connectionString?: string;
}

/** The text fields an Oracle connection reads. */
type TextField = "host" | "user" | "password" | "database" | "serviceName" | "connectionString";

/** The dialog's labels of the two fields that can name the service. */
type ServiceNameLabel = "Service Name" | "Database Name";

/** A text field's value, or undefined where the connection does not set it; any other type is refused by name. */
function textField(connection: OpenContext["connection"], name: TextField): string | undefined {
  const value: ConnectionFieldValue | undefined = connection[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new DatabaseConfigError(`The Oracle connection's ${name} is not text`);
  return value;
}

/**
 * The fields the connection names. A connection string stands in for the host: a connection that names neither is
 * refused in the legacy provider's words, and a field of the wrong type by name.
 *
 * @throws {DatabaseConfigError} When the connection names neither a host nor a connection string, or a field holds a
 *   value of the wrong type.
 */
export function readEndpoint(connection: OpenContext["connection"]): OracleEndpoint {
  const port = connection.port;
  if (port !== undefined && typeof port !== "number") {
    throw new DatabaseConfigError("The Oracle connection's port is not a number");
  }
  const fields: Record<string, string | number> = {};
  for (const name of ["host", "user", "password", "database", "serviceName", "connectionString"] as const) {
    const value = textField(connection, name);
    if (value !== undefined) fields[name] = value;
  }
  if (port !== undefined) fields.port = port;
  const endpoint = fields as OracleEndpoint;
  if (!endpoint.connectionString && !endpoint.host) throw new DatabaseConfigError(HOST_REQUIRED);
  return endpoint;
}

/**
 * The field that names the service, by its label, and what it holds: Service Name, else Database Name, else none. A
 * field of only white space names nothing, since the listener would answer such a name with its default service, a
 * database nobody chose. A name is handed on as it was typed.
 */
function namedService(endpoint: OracleEndpoint): { label: ServiceNameLabel; name: string } | undefined {
  if (endpoint.serviceName?.trim()) return { label: "Service Name", name: endpoint.serviceName };
  if (endpoint.database?.trim()) return { label: "Database Name", name: endpoint.database };
  return undefined;
}

/** Whether the connection names no service: no service name, no database and no connection string. */
export function namesNoService(endpoint: OracleEndpoint): boolean {
  return !endpoint.connectionString && namedService(endpoint) === undefined;
}

/**
 * The connect string the driver dials: a pasted connection string as it is, else `host:port/service`, where the
 * service is the service name, else the database, else `ORCL`, and the port 1521 where the connection names none. A
 * `service` of null writes no service, so the listener's default service answers where it has one: what a session
 * dials where the connection names no service and the listener does not know `ORCL` (`connect` in `./session`).
 *
 * TCPS is how the Thin driver is told to negotiate TLS at all: it calls `tls.connect` only when the resolved address
 * protocol is TCPS (audited in the installed package, `oracledb/lib/thin/sqlnet/ntTcp.js`), so `tcps://` is written
 * exactly when the open states a TLS mode other than `disable`. A pasted connect string returns unchanged, so its own
 * protocol, or its full TNS descriptor, decides for it; rewriting it would drop what only the user knows.
 *
 * @throws {DatabaseConfigError} When the endpoint names neither a connection string nor a host.
 */
export function connectString(
  ctx: Pick<OpenContext, "tls">,
  endpoint: OracleEndpoint,
  service: string | null = namedService(endpoint)?.name ?? ORACLE_DEFAULT_SERVICE_NAME,
): string {
  if (endpoint.connectionString) {
    return endpoint.connectionString;
  }
  // `readEndpoint` refuses an endpoint that names neither, so this answers only an endpoint built some other way.
  if (!endpoint.host) throw new DatabaseConfigError(HOST_REQUIRED);

  const port = endpoint.port || ORACLE_DEFAULT_PORT;
  const scheme = ctx.tls !== undefined && ctx.tls.mode !== "disable" ? "tcps://" : "";

  return `${scheme}${endpoint.host}:${port}${service === null ? "" : `/${service}`}`;
}

/**
 * Oracle has no `rejectUnauthorized` equivalent: Thin mode calls `tls.connect` with
 * `rejectUnauthorized: true` unconditionally, so the chain is checked in every TCPS
 * connection and a self-signed server is reachable only by supplying its CA here.
 * What IS optional is the DN/hostname check, which `verify-full` asks for and
 * `require`/`verify-ca` do not, so those two map to `sslServerDNMatch: false`
 * rather than to a weaker chain check, which no knob offers.
 *
 * @throws {DatabaseConfigError} A field that does not hold what it is for.
 */
export function tlsAttributes(tls: OpenContext["tls"]): { sslServerDNMatch?: boolean; walletContent?: string } {
  if (tls === undefined || tls.mode === "disable") return {};

  const wallet = walletContent(tls);

  return {
    // `verify-system` asks for the same server-name match as `verify-full`; what it does
    // NOT ask for is a CA, so with none pasted the chain is checked by the runtime's own
    // authorities - which is exactly what the mode means (D26).
    sslServerDNMatch: CHECKS_SERVER_NAME.has(tls.mode),
    ...(wallet ? { walletContent: wallet } : {}),
  };
}

/**
 * The settings' three fields as `walletContent`, the one PEM text the driver takes. Their order carries what each is
 * for: OpenSSL shows the server the first certificate of it, which is the client's, and the driver as the package
 * patches it (`walletOptions` in `oracledb/lib/thin/sqlnet/ntTcp.js`) checks the server by what stands behind the first
 * private key, or by the whole text where it holds none, and by the runtime's own authorities where nothing stands there.
 *
 * So each field is read for what it is for alone and written anew: a private key pasted with the CA, or a chain pasted
 * with the client's key, would change what the server is checked by.
 */
function walletContent({ caCert, clientCert, clientKey }: TlsSettings): string {
  if (!clientCert !== !clientKey) throw new DatabaseConfigError(CLIENT_PAIR);
  const blocks: string[] = [];
  if (clientCert && clientKey) {
    const shown = certificates("ssl.clientCert", clientCert);
    const key = privateKey(clientKey);
    if (!shown[0]?.checkPrivateKey(key)) throw new DatabaseConfigError(CLIENT_KEY_OF_ANOTHER);
    blocks.push(...shown.map(String), String(key.export({ type: "pkcs8", format: "pem" })));
  }
  if (caCert) blocks.push(...certificates("ssl.caCert", caCert).map(String));
  return blocks.join("\n");
}

/** The certificates in `pem`, the text of `field`. */
function certificates(field: string, pem: string): X509Certificate[] {
  const blocks = pem.match(PEM_CERTIFICATE);
  if (blocks === null) throw new DatabaseConfigError(noCertificates(field));
  try {
    return blocks.map((block) => new X509Certificate(block));
  } catch {
    throw new DatabaseConfigError(noCertificates(field));
  }
}

function privateKey(pem: string): KeyObject {
  try {
    return createPrivateKey(pem);
  } catch {
    throw new DatabaseConfigError(CLIENT_KEY);
  }
}

/** A host without the brackets an IPv6 literal is written in; any other host unchanged. */
function unbracketed(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/**
 * The refusals made before the driver is handed anything, the first two in the legacy provider's order.
 *
 * Through an SSH tunnel (`ctx.tunnelFarEnd`), a mode that checks the server's name is refused. The Thin driver checks
 * the name against the address it dials (`dnMatch` in `oracledb/lib/thin/sqlnet/ntTcp.js`) and offers no option that
 * names another host, so through a tunnel it would check the tunnel's local forward rather than the server the tunnel
 * forwards to. verify-ca and require check no name, so they dial the tunnel as before, and a direct connection checks
 * the host it dials, which is the right name. The driver's version is written into the sentence, and a test fails when
 * the installed one differs, so an upgrade revisits this refusal.
 *
 * Where the settings choose a mode that encrypts, a client certificate without its key is refused, and a key without
 * its certificate.
 *
 * Beside an SSH tunnel, a connection string is refused: oracledb dials the address a connect string names, so it would
 * reach the server past the tunnel. Studio hands the far end only when it opened the tunnel.
 *
 * Where the connection names no connect string, a service name that holds a `?`, a `(` or a `)` is refused by its field:
 * they are a connect string's own characters. In Thin mode the driver reads what follows a `?` as options
 * (`findExtendedSettingPosition` in `oracledb/lib/thin/sqlnet/ezConnectResolver.js`) and refuses a parenthesis in the
 * name (NJS-515); in Thick mode the Oracle client library reads the text.
 *
 * A connect string is decided on as the driver itself reads it (`readConnectString`), whatever its spelling. One that
 * names a wallet directory is refused: the connection's TLS material is the PEM text its SSL / TLS settings hand the
 * driver as `walletContent`. One that asks for token authentication is refused too (`TOKEN_AUTH_REFUSED`): the driver
 * would read the token from the machine Studio runs on. Where those settings choose a mode that encrypts, one that does not ask for TCPS at every
 * address, or is a TNS alias, is refused, since the driver would dial it without TLS; and where the mode checks the
 * server's name, one that turns that check off is refused, since a description's entries are read after the
 * attributes the mode sets (`networkSession.js`); and one that asks for encryption-only TLS (`USE_EZ_TLS`), under
 * which the driver checks no certificate, is refused beside any mode that encrypts (`encryptionOnlyBesideMode`). Where
 * the settings choose no mode, the connect string decides, as before. A text the driver cannot read fails with the driver's error, as the connect would.
 *
 * @throws {DatabaseConfigError} For each refusal, and when the tunnel's far end names no host, so there is no name
 *   to check the server's certificate against.
 * @throws {ConnectionError} A connect string the driver cannot read.
 */
export function assertDialable(ctx: Pick<OpenContext, "tls" | "tunnelFarEnd">, endpoint: OracleEndpoint): void {
  const farEnd = ctx.tunnelFarEnd;
  const mode = ctx.tls?.mode;
  if (farEnd !== undefined && mode !== undefined && CHECKS_SERVER_NAME.has(mode)) {
    if (farEnd.host === "") {
      throw new DatabaseConfigError(
        "The SSH tunnel's far end names no host, so there is no name to check the server's certificate against.",
      );
    }
    throw new DatabaseConfigError(
      `TLS mode "${mode}" checks the server's name, and through an SSH tunnel node-oracledb 26.2.0 can only check ` +
        `the tunnel's local address rather than ${unbracketed(farEnd.host)}. Use verify-ca with the server's CA ` +
        "certificate through a tunnel, or connect without the tunnel.",
    );
  }
  if (endpoint.connectionString && farEnd !== undefined) {
    throw new DatabaseConfigError(CONNECTION_STRING_BESIDE_TUNNEL);
  }
  const connectString = endpoint.connectionString;
  if (!connectString) {
    const service = namedService(endpoint);
    const character = service?.name.match(/[?()]/)?.[0];
    if (service !== undefined && character !== undefined) {
      throw new DatabaseConfigError(connectStringInServiceName(service.label, character));
    }
    return;
  }
  const reading = driverReading(connectString);
  const descriptions = reading === "alias" ? [] : reading;
  if (descriptions.some(({ params }) => params.walletLocation !== undefined)) {
    throw new DatabaseConfigError(WALLET_DIRECTORY_REFUSED);
  }
  if (descriptions.some(({ params }) => params.tokenAuthParams !== undefined)) {
    throw new DatabaseConfigError(TOKEN_AUTH_REFUSED);
  }
  if (mode === undefined || mode === "disable") return;
  // TCPS is the one protocol the Thin driver negotiates TLS under (`ntTcp.js`); a TNS alias is resolved from a file
  // Studio does not read, so what it asks for is not known, and it is refused here too.
  const tcps =
    descriptions.length > 0 &&
    descriptions.every(
      ({ protocols }) => protocols.length > 0 && protocols.every((protocol) => protocol?.toUpperCase() === "TCPS"),
    );
  if (!tcps) throw new DatabaseConfigError(connectStringWithoutTcps(mode));
  if (descriptions.some(({ params }) => params.useEzTLS === true)) {
    throw new DatabaseConfigError(encryptionOnlyBesideMode(mode));
  }
  const relaxed = descriptions.some(
    ({ params }) => params.sslServerDNMatch === false || params.sslAllowWeakDNMatch === true,
  );
  if (CHECKS_SERVER_NAME.has(mode) && relaxed) throw new DatabaseConfigError(nameCheckRelaxedBesideMode(mode));
}

/** What a session signs in with, pooled or standalone: the user, the password, the connect string and TLS. */
export function sessionAttributes(ctx: Pick<OpenContext, "tls">, endpoint: OracleEndpoint): oracledb.PoolAttributes {
  return {
    user: endpoint.user,
    password: endpoint.password,
    connectString: connectString(ctx, endpoint),
    ...tlsAttributes(ctx.tls),
  };
}

/**
 * The pool the session opens: the session's attributes, and the open's pool settings, or Studio's defaults where the
 * open states none. `dialled` is the connect string, the one the connection's fields write unless another is handed. The
 * idle timeout is handed in whole seconds, as the driver's `poolTimeout` takes it.
 */
export function poolAttributes(
  ctx: Pick<OpenContext, "tls" | "pool">,
  endpoint: OracleEndpoint,
  dialled: string = connectString(ctx, endpoint),
): oracledb.PoolAttributes {
  const pool = ctx.pool ?? ORACLE_DEFAULT_POOL;
  return {
    ...sessionAttributes(ctx, endpoint),
    connectString: dialled,
    poolMin: pool.min,
    poolMax: pool.max,
    poolTimeout: Math.floor(pool.idleTimeout / 1000),
  };
}
