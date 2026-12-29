/**
 * The connection's fields as the client dials them: the endpoint, its TLS, the region requests are signed for and the
 * keys they are signed with. Everything a connection is refused for is refused here, before a transport exists, and no
 * refusal repeats a credential.
 *
 * Every rule about the host reads the address the connection is for: through an SSH tunnel the dialled host is this
 * machine, and the far end is the one that decides.
 */
import type { ConnectionFieldValues, TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import {
  type HttpOrigin,
  httpOrigin,
  type SigV4Credentials,
  type TlsMaterial,
  validateHost,
} from "@libredb/provider-sdk/net";
import { configError } from "./errors";
import { plaintextRefused } from "./plaintext";
import { secretForms } from "./server-text";

const DEFAULT_PORT = 443;
/** What a server that is not AWS is signed for where Region is empty; such a server takes any region. */
const DEFAULT_REGION = "us-east-1";
/** The workgroup every account has. */
const DEFAULT_WORKGROUP = "primary";

export interface ConnectionInput {
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings | undefined;
  readonly tunnelFarEnd?: TunnelFarEnd | undefined;
}

export interface ConnectionOptions {
  readonly origin: HttpOrigin;
  readonly tls: TlsMaterial | null;
  readonly region: string;
  readonly workgroup: string;
  /** Where Athena is asked to write results, or undefined where the workgroup says it. */
  readonly outputLocation: string | undefined;
  /** The database a table name without one is looked up in. */
  readonly database: string | undefined;
  readonly credentials: SigV4Credentials;
  /** Every form of the secret key and the session token a server's text is searched for before it is quoted. */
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
/** What stands before it, with the region: a regional endpoint, FIPS or not, or one of a VPC. */
const AWS_SERVICE = /^(?:athena(?:-fips)?\.([a-z0-9-]+)|(?:[a-z0-9-]+\.)+athena(?:-fips)?\.([a-z0-9-]+)\.vpce)$/;

/** Printable ASCII but the characters that end a field of the Authorization header: space, comma, `/` and `=`. */
const ACCESS_KEY_ID = /^[\x21-\x2b\x2d\x2e\x30-\x3c\x3e-\x7e]{1,512}$/;
const UNSEEN = /[\s\p{Cc}]/u;
/** What the transport sends as one header's value. */
const SESSION_TOKEN = /^[\x21-\x7e]{1,8192}$/;
const REGION = /^[a-z0-9-]{1,64}$/;
const WORKGROUP = /^[a-zA-Z0-9._-]{1,128}$/;
const OUTPUT_LOCATION = /^s3:\/\/[a-z0-9][a-z0-9.-]{1,61}[a-z0-9](?:\/[^\x00-\x1f\x7f]{0,900})?$/;
const DATABASE = /^[^\x00-\x1f\x7f]{1,255}$/;

const KEY_ID_MISSING = "Access key ID is required. Nothing was sent.";
const KEY_ID_FORM =
  "Access key ID must be 1 to 512 printable ASCII characters without spaces, commas, equals signs or slashes, because it is sent inside the signed Authorization header. Nothing was sent.";
const SECRET_MISSING = "Secret access key is required. Nothing was sent.";
const SECRET_FORM =
  "Secret access key holds white space or a control character: paste the key alone. Nothing was sent.";
const TOKEN_FORM =
  "Session token must be at most 8,192 visible ASCII characters without white space: paste the token alone. Nothing was sent.";
const REGION_FORM =
  "Region must be 1 to 64 lower-case letters, digits or hyphens, such as us-east-1. Nothing was sent.";
const WORKGROUP_FORM = "Workgroup must be 1 to 128 letters, digits, dots, underscores or hyphens. Nothing was sent.";
const OUTPUT_LOCATION_FORM =
  "Query result location must be an S3 address such as s3://my-bucket/results/. Nothing was sent.";
const DATABASE_FORM = "Database must be at most 255 characters without control characters. Nothing was sent.";
const ANOTHER_AWS_HOST =
  "This is an AWS address, but not one of Athena's. Enter athena.<region>.amazonaws.com, or the VPC endpoint of Athena. Nothing was sent.";
const AWS_WITHOUT_TLS =
  "An AWS endpoint is reached over TLS with its certificate checked. Choose SSL mode verify-system. Nothing was sent.";
const PLAINTEXT =
  "Query results would cross the network without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, use an SSH tunnel, or tick Connect without TLS. Nothing was sent.";
const INVALID_SSL_MODE = "Invalid ssl.mode: expected disable, require, verify-system, verify-ca or verify-full";
const CLIENT_PAIR = "Invalid ssl.clientCert and ssl.clientKey: give both or neither";

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function credentialsOf({ user, password, sessionToken }: ConnectionFieldValues): SigV4Credentials {
  const [accessKeyId, secretAccessKey, token] = [text(user), text(password), text(sessionToken)];
  if (accessKeyId === "") throw configError(KEY_ID_MISSING);
  if (!ACCESS_KEY_ID.test(accessKeyId)) throw configError(KEY_ID_FORM);
  if (secretAccessKey === "") throw configError(SECRET_MISSING);
  if (UNSEEN.test(secretAccessKey)) throw configError(SECRET_FORM);
  if (token === "") return { accessKeyId, secretAccessKey };
  if (!SESSION_TOKEN.test(token)) throw configError(TOKEN_FORM);
  return { accessKeyId, secretAccessKey, sessionToken: token };
}

function regionOf(value: unknown, hostRegion: string | undefined): string {
  const region = text(value);
  if (region !== "" && !REGION.test(region)) throw configError(REGION_FORM);
  if (hostRegion !== undefined && region !== "" && region !== hostRegion) {
    throw configError(
      `Host names the region ${hostRegion}, and Region says ${region}. Clear Region or correct Host. Nothing was sent.`,
    );
  }
  return hostRegion ?? (region === "" ? DEFAULT_REGION : region);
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

/** A field's text where it has the form, undefined where it is empty. */
function formed(value: unknown, form: RegExp, sentence: string): string | undefined {
  const given = text(value);
  if (given === "") return undefined;
  if (!form.test(given)) throw configError(sentence);
  return given;
}

/**
 * The region an endpoint of Athena names, or undefined for a host that is not of AWS. Another host of AWS is refused
 * and not taken for a server of the user's own, since the host decides who is sent the session token.
 */
function awsRegionOf(host: string): string | undefined {
  const suffix = AWS_SUFFIXES.find((each) => host === each || host.endsWith(`.${each}`));
  if (suffix === undefined) return undefined;
  const service = AWS_SERVICE.exec(host.slice(0, -suffix.length - 1));
  if (service === null) throw configError(ANOTHER_AWS_HOST);
  return service[1] ?? service[2];
}

export function readConnectionOptions(input: ConnectionInput): ConnectionOptions {
  const { connection, tls: settings, tunnelFarEnd } = input;
  const credentials = credentialsOf(connection);
  const workgroup = formed(connection.workgroup, WORKGROUP, WORKGROUP_FORM) ?? DEFAULT_WORKGROUP;
  const outputLocation = formed(connection.outputLocation, OUTPUT_LOCATION, OUTPUT_LOCATION_FORM);
  const database = formed(connection.database, DATABASE, DATABASE_FORM);
  const dialled = httpOrigin("http", connection.host, connection.port ?? DEFAULT_PORT, configError);
  // Without the root's dot, which names the same host and which a certificate does not write.
  const farEnd = (tunnelFarEnd === undefined ? dialled.host : validateHost(tunnelFarEnd.host, configError)).replace(
    /\.$/,
    "",
  );
  const hostRegion = awsRegionOf(farEnd);
  const region = regionOf(connection.region, hostRegion);
  const tls = tlsMaterial(settings, farEnd);
  if (hostRegion !== undefined && tls?.rejectUnauthorized !== true) throw configError(AWS_WITHOUT_TLS);
  const tunnelled = tunnelFarEnd !== undefined;
  const consented = connection.allowInsecureAuth === true;
  if (plaintextRefused({ host: dialled.host, tls: tls !== null, tunnelled, consented })) throw configError(PLAINTEXT);
  return {
    origin: { ...dialled, scheme: tls === null ? "http" : "https" },
    tls,
    region,
    workgroup,
    outputLocation,
    database,
    credentials,
    secretForms: secretForms([credentials.secretAccessKey, credentials.sessionToken ?? ""]),
  };
}
