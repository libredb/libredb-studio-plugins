/**
 * The connection's fields as the client dials them: the address, its TLS, the sign-in and the namespace. Everything a
 * connection is refused for is refused here, before a transport exists, and no refusal repeats a value of a secret.
 *
 * Every rule about the host reads the address the connection is for: through an SSH tunnel the dialled host is this
 * machine, and the certificate is the far end's.
 *
 * Token URL is a second address, which the client secret is sent to. It is dialled under the connection's own TLS
 * settings where it is the same server, and under the authorities of this machine where it is another one: what the
 * dialog holds of a certificate is for Host.
 */
import type { ConnectionFieldValues, TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { type HttpOrigin, httpOrigin, type TlsMaterial, validateHost } from "@libredb/provider-sdk/net";
import { asPath, isPlainPath } from "./catalog-config";
import { configError } from "./errors";
import { NAME_FORM, partsOf } from "./names";
import { plaintextRefused } from "./plaintext";
import { secretForms } from "./server-text";
import type { AwsKeys, SigningScope } from "./sigv4";

const DEFAULT_PORT = 8181;
const DEFAULT_REGION = "us-east-1";

export interface ConnectionInput {
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings | undefined;
  readonly tunnelFarEnd?: TunnelFarEnd | undefined;
}

/** One server as it is dialled. */
export interface Endpoint {
  readonly origin: HttpOrigin;
  readonly tls: TlsMaterial | null;
  /** The name and the port it knows itself by, where a tunnel's local end is dialled. */
  readonly authority?: TunnelFarEnd;
}

/** How a client asks for a token, and where. */
export interface ClientCredentials {
  readonly kind: "oauth";
  readonly clientId: string;
  readonly clientSecret: string;
  readonly scope: string | undefined;
  readonly endpoint: Endpoint;
  readonly path: string;
  /** Whether the address is one of Token URL. */
  readonly isElsewhere: boolean;
}

export type SignIn =
  | { readonly kind: "none" }
  | { readonly kind: "token"; readonly token: string }
  | ClientCredentials
  | { readonly kind: "sigv4"; readonly keys: AwsKeys; readonly signedFor: SigningScope };

export interface ConnectionOptions extends Endpoint {
  /** What stands before `/v1`, empty for nothing. */
  readonly base: string;
  readonly warehouse: string | undefined;
  /** The namespace the tree begins with, or undefined for all of them. */
  readonly namespace: readonly string[] | undefined;
  readonly signIn: SignIn;
  /** Every form of the secrets a server's text is searched for before it is quoted. */
  readonly secretForms: readonly string[];
}

/**
 * What an endpoint of AWS ends in: `dnsSuffix` and `dualStackDnsSuffix` of every partition in botocore 1.45.8's
 * `partitions.json`.
 */
const AWS_SUFFIXES = Object.freeze([
  // The commercial and the GovCloud partitions.
  "amazonaws.com",
  "api.aws",
  // China.
  "amazonaws.com.cn",
  "api.amazonwebservices.com.cn",
  // European Sovereign.
  "amazonaws.eu",
  "api.amazonwebservices.eu",
  // The isolated ones: iso, iso-b, iso-e and iso-f.
  "c2s.ic.gov",
  "api.aws.ic.gov",
  "sc2s.sgov.gov",
  "api.aws.scloud",
  "cloud.adc-e.uk",
  "api.cloud-aws.adc-e.uk",
  "csp.hci.ic.gov",
  "api.aws.hci.ic.gov",
]);
/** What stands before it: a regional endpoint of a service with a catalog, or one of a VPC. */
const AWS_CATALOG = /^(?:[a-z0-9-]+\.)*?(glue|s3tables)(?:-fips)?\.([a-z0-9-]+)(?:\.vpce)?$/;

const PATH_FORM =
  "Path prefix starts with / and takes a plain path such as /api/catalog, without /v1, which is added by itself. Nothing was sent.";
const WAREHOUSE_FORM = "Warehouse must be at most 2,048 characters without control characters. Nothing was sent.";
const CLIENT_ID_MISSING = "Client ID is required. Nothing was sent.";
const CLIENT_ID_FORM = "Client ID must be 1 to 512 printable ASCII characters without spaces. Nothing was sent.";
const KEY_ID_MISSING = "Access key ID is required. Nothing was sent.";
const KEY_ID_FORM =
  "Access key ID must be 1 to 512 printable ASCII characters without spaces, commas, equals signs or slashes, because it is sent inside the signed Authorization header. Nothing was sent.";
const USER_UNUSED =
  "Client ID or access key ID belongs to another sign-in. Clear it, or choose the sign-in. Nothing was sent.";
const PASSWORD_UNUSED =
  "A token or a secret is given and no sign-in is chosen. Choose one under Sign-in, or clear it. Nothing was sent.";
const PASSWORD_MISSING = "Token or secret is required. Nothing was sent.";
const PASSWORD_FORM =
  "Token or secret holds a blank or a character that is not ASCII, or is longer than 8,000 characters: paste the text alone. Nothing was sent.";
const SESSION_TOKEN_FORM =
  "Session token must be at most 8,192 visible ASCII characters without white space: paste the token alone. Nothing was sent.";
const SCOPE_FORM = "Scope is one or more words of plain characters with a blank between them. Nothing was sent.";
const REGION_FORM =
  "Region must be 1 to 64 lower-case letters, digits or hyphens, such as us-east-1. Nothing was sent.";
const TOKEN_URL_FORM =
  "Token URL is a whole address such as https://login.example.com/realms/lake/protocol/openid-connect/token. Nothing was sent.";
const TOKEN_URL_AND_TUNNEL =
  "An SSH tunnel carries one address, and Token URL is a second one. Clear it, or turn the tunnel off. Nothing was sent.";
const TOKEN_URL_PLAINTEXT =
  "The client secret would cross the network without TLS to Token URL. Write its https:// address, or tick Send the secret without TLS. Nothing was sent.";
const AWS_WITHOUT_TLS =
  "An AWS endpoint is reached over TLS with its certificate checked. Choose SSL mode verify-system. Nothing was sent.";
const PLAINTEXT =
  "The token or the secret would cross the network without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, use an SSH tunnel, or tick Send the secret without TLS. Nothing was sent.";
const SIGN_IN_UNKNOWN = "Sign-in is none, token, oauth or sigv4. Nothing was sent.";
const INVALID_SSL_MODE = "Invalid ssl.mode: expected disable, require, verify-system, verify-ca or verify-full";
const CLIENT_PAIR = "Invalid ssl.clientCert and ssl.clientKey: give both or neither";

/** What a header or a form holds of a secret: visible ASCII, and as much of it as a header takes behind "Bearer ". */
const PASSWORD = /^[\x21-\x7e]{1,8000}$/;
const CLIENT_ID = /^[\x21-\x7e]{1,512}$/;
/** Without the characters that end a field of the Authorization header: comma, `/` and `=`. */
const ACCESS_KEY_ID = /^[\x21-\x2b\x2d\x2e\x30-\x3c\x3e-\x7e]{1,512}$/;
const SESSION_TOKEN = /^[\x21-\x7e]{1,8192}$/;
const SCOPE = /^(?=.{1,1024}$)[\x21-\x7e]+(?: [\x21-\x7e]+)*$/;
const REGION = /^[a-z0-9-]{1,64}$/;
const WAREHOUSE = /^\P{Cc}{1,2048}$/u;
const PATH = /^(?:\/(?:[A-Za-z0-9._~-]|%[0-9A-Fa-f]{2})+)+$/;
const MAX_URL = 2_048;

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** A field's text where it has the form, undefined where it is empty. */
function formed(value: unknown, form: RegExp, sentence: string): string | undefined {
  const given = text(value);
  if (given === "") return undefined;
  if (!form.test(given)) throw configError(sentence);
  return given;
}

function required(value: unknown, form: RegExp, missing: string, sentence: string): string {
  const given = formed(value, form, sentence);
  if (given === undefined) throw configError(missing);
  return given;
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

/** A host as a certificate names it: an IPv6 address without its brackets. */
const identityOf = (host: string): string => host.replace(/^\[(.*)\]$/, "$1");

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
    identity: identityOf(identity),
  };
}

function baseOf(value: unknown): string {
  const given = text(value).replace(/\/$/, "");
  if (given === "") return "";
  if (!PATH.test(given) || !isPlainPath(given.slice(1)) || /\/v1$/.test(given)) throw configError(PATH_FORM);
  return asPath(given);
}

/** Of a host of AWS, the service and the region its name states; undefined for any other host. */
function awsHostOf(host: string): { readonly service?: string; readonly region?: string } | undefined {
  const suffix = AWS_SUFFIXES.find((each) => host === each || host.endsWith(`.${each}`));
  if (suffix === undefined) return undefined;
  const [, service, region] = AWS_CATALOG.exec(host.slice(0, -suffix.length - 1)) ?? [];
  return service === undefined || region === undefined ? {} : { service, region };
}

function signedForOf(value: unknown, aws: ReturnType<typeof awsHostOf>): SigningScope {
  const region = formed(value, REGION, REGION_FORM);
  if (aws?.region !== undefined && region !== undefined && region !== aws.region) {
    throw configError(
      `Host names the region ${aws.region}, and Region says ${region}. Clear Region or correct Host. Nothing was sent.`,
    );
  }
  return { service: aws?.service ?? "s3tables", region: aws?.region ?? region ?? DEFAULT_REGION };
}

interface TokenAddress {
  readonly endpoint: Endpoint;
  readonly path: string;
}

/** The address of Token URL, whose host is dialled as it stands there. */
function tokenAddressOf(written: string, { origin, tls }: Endpoint): TokenAddress {
  const url = written.length <= MAX_URL && /^https?:\/\/[^/]/i.test(written) ? URL.parse(written) : null;
  if (url === null || url.username !== "" || url.password !== "" || /[?#\s]/.test(written)) {
    throw configError(TOKEN_URL_FORM);
  }
  const scheme = url.protocol === "https:" ? "https" : "http";
  const port = url.port === "" ? (scheme === "https" ? 443 : 80) : Number(url.port);
  const dialled = httpOrigin(scheme, url.hostname, port, configError);
  const path = asPath(url.pathname);
  if (path.includes("//")) throw configError(TOKEN_URL_FORM);
  if (dialled.scheme === origin.scheme && dialled.host === origin.host && dialled.port === origin.port) {
    return { endpoint: { origin, tls }, path };
  }
  const own = { rejectUnauthorized: true, identity: identityOf(dialled.host.replace(/\.$/, "")) };
  return { endpoint: { origin: dialled, tls: scheme === "https" ? own : null }, path };
}

/** The fields of the sign-in, and the endpoint they are for. */
function signInOf(
  { connection, tunnelFarEnd }: ConnectionInput,
  endpoint: Endpoint,
  base: string,
  aws: ReturnType<typeof awsHostOf>,
): SignIn {
  const kind = text(connection.authMethod) || "none";
  const { user, password } = connection;
  if ((kind === "none" || kind === "token") && text(user) !== "") throw configError(USER_UNUSED);
  const secret = (): string => required(password, PASSWORD, PASSWORD_MISSING, PASSWORD_FORM);
  switch (kind) {
    case "none":
      if (text(password) !== "") throw configError(PASSWORD_UNUSED);
      return { kind };
    case "token":
      return { kind, token: secret() };
    case "oauth": {
      const clientId = required(user, CLIENT_ID, CLIENT_ID_MISSING, CLIENT_ID_FORM);
      const clientSecret = secret();
      const scope = formed(connection.oauthScope, SCOPE, SCOPE_FORM);
      const url = text(connection.tokenUrl);
      if (url !== "" && tunnelFarEnd !== undefined) throw configError(TOKEN_URL_AND_TUNNEL);
      const address = url === "" ? { endpoint, path: `${base}/v1/oauth/tokens` } : tokenAddressOf(url, endpoint);
      return { kind, clientId, clientSecret, scope, isElsewhere: url !== "", ...address };
    }
    case "sigv4": {
      const accessKeyId = required(user, ACCESS_KEY_ID, KEY_ID_MISSING, KEY_ID_FORM);
      const secretAccessKey = secret();
      const sessionToken = formed(connection.sessionToken, SESSION_TOKEN, SESSION_TOKEN_FORM);
      return {
        kind,
        keys: { accessKeyId, secretAccessKey, ...(sessionToken === undefined ? {} : { sessionToken }) },
        signedFor: signedForOf(connection.region, aws),
      };
    }
    default:
      throw configError(SIGN_IN_UNKNOWN);
  }
}

/** The secrets of a sign-in, and whether one of them is sent to the catalog itself. */
function secretsOf(signIn: SignIn): { readonly secrets: readonly string[]; readonly isSent: boolean } {
  switch (signIn.kind) {
    case "none":
      return { secrets: [], isSent: false };
    case "token":
      return { secrets: [signIn.token], isSent: true };
    case "oauth":
      return { secrets: [signIn.clientSecret], isSent: true };
    case "sigv4": {
      const { secretAccessKey, sessionToken } = signIn.keys;
      return sessionToken === undefined
        ? { secrets: [secretAccessKey], isSent: false }
        : { secrets: [secretAccessKey, sessionToken], isSent: true };
    }
  }
}

export function readConnectionOptions(input: ConnectionInput): ConnectionOptions {
  const { connection, tls: settings, tunnelFarEnd } = input;
  const base = baseOf(connection.apiPath);
  const warehouse = formed(connection.warehouse, WAREHOUSE, WAREHOUSE_FORM);
  const schema = text(connection.schema);
  const namespace = schema === "" ? undefined : partsOf(schema);
  if (schema !== "" && namespace === undefined) throw configError(`${NAME_FORM} Nothing was sent.`);
  const dialled = httpOrigin("http", connection.host, connection.port ?? DEFAULT_PORT, configError);
  // Without the root's dot, which names the same host and which a certificate does not write.
  const farEnd = (tunnelFarEnd === undefined ? dialled.host : validateHost(tunnelFarEnd.host, configError)).replace(
    /\.$/,
    "",
  );
  const tls = tlsMaterial(settings, farEnd);
  const origin: HttpOrigin = { ...dialled, scheme: tls === null ? "http" : "https" };
  const aws = awsHostOf(farEnd.toLowerCase());
  const endpoint = {
    origin,
    tls,
    ...(tunnelFarEnd === undefined ? {} : { authority: { host: farEnd, port: tunnelFarEnd.port } }),
  };
  const signIn = signInOf(input, endpoint, base, aws);
  if (aws !== undefined && tls?.rejectUnauthorized !== true) throw configError(AWS_WITHOUT_TLS);
  const { secrets, isSent } = secretsOf(signIn);
  const consented = connection.allowInsecureAuth === true;
  const tunnelled = tunnelFarEnd !== undefined;
  if (isSent && plaintextRefused({ host: dialled.host, tls: tls !== null, tunnelled, consented })) {
    throw configError(PLAINTEXT);
  }
  if (signIn.kind === "oauth" && signIn.isElsewhere) {
    const { host } = signIn.endpoint.origin;
    const mayBePlain = consented && awsHostOf(host) === undefined;
    const second = { host, tls: signIn.endpoint.tls !== null, tunnelled: false, consented: mayBePlain };
    if (plaintextRefused(second)) throw configError(TOKEN_URL_PLAINTEXT);
  }
  return { ...endpoint, base, warehouse, namespace, signIn, secretForms: secretForms(secrets) };
}
