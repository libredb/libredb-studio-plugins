/**
 * The connection a Prometheus session dials (#1085 S1, sections 3.4 and 3.6), read from the open's context: the origin
 * and the endpoint every request URL is built through, the TLS the SSL / TLS panel yields, the tenant, the two
 * credential fields, and the SSH tunnel's far end. No socket opens here, and every refusal is a `DatabaseConfigError`
 * raised before any sender exists, repeating nothing of the value it refuses.
 *
 * - The host is required ("A Prometheus connection needs a host", as the legacy provider refused it), and the host and
 *   the port are validated by the SDK's `httpOrigin`, whose refusal names the field and never the value; an absent port
 *   is 9090, the port the declaration states, for either scheme. `endpointUrl` then builds each request URL from the
 *   origin and checks its host, port and path again.
 * - The path prefix is what stands before the API's own paths on a server that serves it under one. The endpoint puts it
 *   in front of every path, the health probes' included, and nothing else here or above knows of it. It is plain
 *   segments alone, so it can name neither another host nor a directory above.
 * - The tenant is the value of one request header, in the characters Mimir and Cortex take for a tenant's name, which
 *   no header is broken by. The patterns of both are the manifest's `fieldRules`, which the dialog holds a value to; a
 *   connection from a file or the API meets them here.
 * - The TLS is the legacy provider's `tlsMaterialFor`: none for no panel or the mode `disable`; otherwise the server's
 *   certificate is verified unless the mode is `require`, the panel's own `rejectUnauthorized` winning either way, and
 *   the CA, the client certificate and its key are carried where the panel holds text (a cleared form field is ""),
 *   each as given. `require` encrypts without checking, because a self-hosted server ordinarily presents a self-signed
 *   certificate. The identity the certificate is checked against is the host, or the SSH tunnel's far end when a
 *   tunnel carries the connection (`ctx.tunnelFarEnd`), never the local forward the origin then names; an IPv6 literal
 *   without its brackets.
 * - The user and the password are read as the connection holds them, an empty one as unset; a value that is not text
 *   is refused naming the field. The rules a credential must pass before it becomes a header are the HTTP API reader's
 *   (`http-transport.ts`), which alone knows the header.
 *
 * The address literal is checked by the call's egress service when the sender's transport is built (`send.ts`), not
 * here.
 */
import type { ConnectionFieldValues, TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { endpointUrl, type HttpOrigin, httpOrigin, type TlsMaterial } from "@libredb/provider-sdk/net";
import { DatabaseConfigError } from "./kinds";

/** The port the declaration states, for either scheme. */
const PROMETHEUS_DEFAULT_PORT = 9090;

/** The refusal of a connection that names no host. */
export const PROMETHEUS_NEEDS_A_HOST = "A Prometheus connection needs a host";

/** What the connection is read from: the open context's connection, TLS settings and tunnel. */
export interface PrometheusConnectionInput {
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings;
  readonly tunnelFarEnd?: TunnelFarEnd;
}

/** The two connection fields authentication is built from (6.1), each absent when unset. */
export interface ConnectionCredentials {
  readonly user?: string;
  readonly password?: string;
}

export interface PrometheusConnection {
  /** What is dialled: the validated host and port, the local forward under a tunnel; `https` exactly when TLS is on. */
  readonly origin: HttpOrigin;
  /** Every request URL, built from the origin: a fixed path and parameters, never a host. */
  readonly endpoint: { url(pathname: string, query?: URLSearchParams): URL };
  /** The SSL / TLS mode as the transport takes it; null for plaintext. */
  readonly tls: TlsMaterial | null;
  /** The tenant every request names, or several joined with `|`; absent when unset. */
  readonly tenant?: string;
  readonly credentials: ConnectionCredentials;
  /** The SSH tunnel's far end, an IPv6 literal without brackets; absent without a tunnel. */
  readonly tunnelFarEnd?: string;
}

/** The API's own path, which a prefix stands before and never holds. */
const API_PATH = "/api/v1";

/** Plain segments, each of characters a URL keeps as they are, and none that names a directory. */
const PATH_PREFIX = /^(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._~-]+)+\/?$/;
const PATH_PREFIX_FORM =
  "Path prefix starts with / and takes a plain path such as /prometheus: no empty, . or .. segment, no space, %, ? or #. Nothing was sent.";
/** What a refusal ends with where the address answers and the API is not found at it. */
export const PATH_PREFIX_ADVICE = "Where the API stands under a path, such as /prometheus, write it in Path prefix.";
const HOLDS_API_PATH = `Path prefix takes what stands before ${API_PATH}: leave that part out. Nothing was sent.`;

/** What Mimir and Cortex take as a tenant's name, which is never `.` or `..`, and several names joined. */
const TENANT =
  /^(?!\.{1,2}(?:\||$))[A-Za-z0-9!_.*'()-]{1,150}(?:\|(?!\.{1,2}(?:\||$))[A-Za-z0-9!_.*'()-]{1,150}){0,31}$/;
const TENANT_FORM =
  "Tenant takes letters, digits and ! - _ . * ' ( ), at most 150 of them and never . or .. alone, and | between at most 32 tenants. Nothing was sent.";

const refuse = (message: string): DatabaseConfigError => new DatabaseConfigError(message);

/** The connection's origin, endpoint, TLS, credentials and tunnel far end, or a refusal before any sender exists. */
export function prometheusConnection(input: PrometheusConnectionInput): PrometheusConnection {
  const { connection } = input;
  // Named, and the value never echoed: which host is legal is the origin builder's question.
  if (connection.host === undefined || connection.host === "") throw refuse(PROMETHEUS_NEEDS_A_HOST);
  const tls = tlsMaterial(input.tls, input.tunnelFarEnd?.host ?? String(connection.host));
  const origin = httpOrigin(
    tls === null ? "http" : "https",
    connection.host,
    connection.port ?? PROMETHEUS_DEFAULT_PORT,
    refuse,
  );
  const user = credentialField(connection.user, "The user name must be text.");
  const password = credentialField(connection.password, "The password or token must be text.");
  const prefix = pathPrefix(connection.apiPath);
  const tenant = tenantField(connection.tenant);
  return {
    origin,
    endpoint: { url: (pathname, query) => new URL(endpointUrl(origin, `${prefix}${pathname}`, refuse, query)) },
    tls,
    ...(tenant === undefined ? {} : { tenant }),
    credentials: { ...(user === undefined ? {} : { user }), ...(password === undefined ? {} : { password }) },
    ...(input.tunnelFarEnd === undefined ? {} : { tunnelFarEnd: unbracketed(input.tunnelFarEnd.host) }),
  };
}

/** What stands before the API's own paths, without a slash at its end; "" when unset. */
function pathPrefix(value: ConnectionFieldValues[string]): string {
  if (value === undefined || value === "") return "";
  if (typeof value !== "string" || !PATH_PREFIX.test(value)) throw refuse(PATH_PREFIX_FORM);
  const prefix = value.endsWith("/") ? value.slice(0, -1) : value;
  if (prefix.endsWith(API_PATH)) throw refuse(HOLDS_API_PATH);
  return prefix;
}

/** The tenant as the header carries it, absent when unset or empty. */
function tenantField(value: ConnectionFieldValues[string]): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || !TENANT.test(value)) throw refuse(TENANT_FORM);
  return value;
}

/** A credential field as text, absent when unset or empty; a value of another type is refused naming the field. */
function credentialField(value: ConnectionFieldValues[string], notText: string): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string") throw refuse(notText);
  return value;
}

/**
 * null for no TLS; otherwise rejectUnauthorized = ssl.rejectUnauthorized ?? ssl.mode !== "require", and each PEM field
 * the panel holds text in.
 */
function tlsMaterial(ssl: TlsSettings | undefined, identity: string): TlsMaterial | null {
  if (ssl === undefined || ssl.mode === "disable") return null;
  return {
    rejectUnauthorized: ssl.rejectUnauthorized ?? ssl.mode !== "require",
    ...(ssl.caCert ? { ca: Buffer.from(ssl.caCert, "utf8") } : {}),
    ...(ssl.clientCert ? { cert: Buffer.from(ssl.clientCert, "utf8") } : {}),
    ...(ssl.clientKey ? { key: Buffer.from(ssl.clientKey, "utf8") } : {}),
    identity: unbracketed(identity),
  };
}

function unbracketed(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}
