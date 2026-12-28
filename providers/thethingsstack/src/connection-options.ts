/**
 * The connection's fields as the client dials them: two endpoints, which are one unless the connection names a host of
 * its own for the Identity Server, the path prefix a proxy adds, and the API key as a header. Everything a connection
 * is refused for is refused here, before a transport exists, and no refusal repeats a value.
 *
 * The key is refused only where it can be no key at all. A form this package does not know is sent, and the server
 * decides, so a later release's keys can be used; for the same reason nothing that keeps the key out of a message
 * rests on its form (`secretForms`).
 */
import type { ConnectionFieldValues, TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { type HttpOrigin, httpOrigin, type TlsMaterial, validateHost } from "@libredb/provider-sdk/net";
import { configError } from "./errors";
import { plaintextRefused } from "./plaintext";
import { secretForms } from "./server-text";

/** The port of a deployment behind a proxy; the server's own TLS port is 8885. */
const DEFAULT_PORT = 443;

export interface ConnectionInput {
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings | undefined;
  readonly tunnelFarEnd?: TunnelFarEnd | undefined;
}

/** One host of the connection: what is dialled, and the TLS it is dialled with. */
export interface Endpoint {
  readonly origin: HttpOrigin;
  readonly tls: TlsMaterial | null;
}

export interface ConnectionOptions {
  readonly main: Endpoint;
  /** The Identity Server's endpoint: `main` itself unless the connection names another host. */
  readonly identity: Endpoint;
  /** Empty, or a prefix such as `/lora`, without a trailing slash. */
  readonly pathPrefix: string;
  readonly headers: Readonly<Record<string, string>>;
  /** Every form of the key a server's text is searched for before it is quoted. */
  readonly secretForms: readonly string[];
  /** Whether the key looks as The Things Stack documents one, for the sentence of a key the server refused. */
  readonly keyHasDocumentedForm: boolean;
}

export const DOCUMENTED_KEY_FORM = "A key of The Things Stack looks like NNSXS.<key id>.<secret>.";
const DOCUMENTED_KEY = /^NNSXS\.[A-Z0-9]{39}\.[A-Z0-9]{52}$/;
const VISIBLE_ASCII = /^[\x21-\x7e]+$/;

const KEY_MISSING = `An API key is required: create one in the Console of The Things Stack, with read rights only. ${DOCUMENTED_KEY_FORM}`;
const KEY_WHITE_SPACE = `The API key holds white space or a line break: paste the key alone. ${DOCUMENTED_KEY_FORM}`;
const KEY_BEARER = `The API key starts with "Bearer": leave that word out, since the package adds it. ${DOCUMENTED_KEY_FORM}`;
const KEY_NOT_ASCII = `The API key holds a character outside visible ASCII, which no header can carry. ${DOCUMENTED_KEY_FORM}`;
const PLAINTEXT =
  'The API key would be sent without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, use an SSH tunnel, or tick "Send the API key without TLS". Nothing was sent.';
const TUNNEL_AND_SECOND_HOST =
  "One SSH tunnel carries one address, and this connection names two hosts. Clear Identity Server host, or turn the tunnel off. Nothing was sent.";
const PREFIX_FORM =
  "Path prefix must start with / and name plain segments, such as /lora, with no query, fragment, percent-encoding, space, or empty, . or .. segment.";
const PREFIX_API = "Path prefix must not repeat the API's own path: the package adds /api/v3 itself.";
const INVALID_SSL_MODE = "Invalid ssl.mode: expected disable, require, verify-system, verify-ca or verify-full";
const CLIENT_PAIR = "Invalid ssl.clientCert and ssl.clientKey: give both or neither";

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function apiKeyOf(value: unknown): string {
  const key = text(value);
  if (key === "") throw configError(KEY_MISSING);
  if (/^bearer\s/i.test(key)) throw configError(KEY_BEARER);
  if (/\s/.test(key)) throw configError(KEY_WHITE_SPACE);
  if (!VISIBLE_ASCII.test(key)) throw configError(KEY_NOT_ASCII);
  return key;
}

/** The prefix a reverse proxy serves the API under. */
function pathPrefixOf(value: unknown): string {
  const written = text(value);
  const prefix = written.endsWith("/") ? written.slice(0, -1) : written;
  if (prefix === "") return "";
  const [first, ...segments] = prefix.split("/");
  const plain = (segment: string) => /^[A-Za-z0-9._~-]+$/.test(segment) && segment !== "." && segment !== "..";
  if (first !== "" || !segments.every(plain)) throw configError(PREFIX_FORM);
  if (segments.includes("api")) throw configError(PREFIX_API);
  return prefix;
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
    // An IPv6 literal without its brackets, and a name without the root's dot: a certificate writes neither.
    identity: identity.replace(/^\[(.*)\]$/, "$1").replace(/\.$/, ""),
  };
}

export function readConnectionOptions(input: ConnectionInput): ConnectionOptions {
  const { connection, tls: settings, tunnelFarEnd } = input;
  const key = apiKeyOf(connection.password);
  const pathPrefix = pathPrefixOf(connection.apiPath);
  const dialled = httpOrigin("http", connection.host, connection.port ?? DEFAULT_PORT, configError);
  const identityHost = text(connection.identityServerHost);
  const secondHost =
    identityHost === ""
      ? dialled.host
      : validateHost(identityHost, (message) => configError(`Identity Server host: ${message}`));
  const tunnelled = tunnelFarEnd !== undefined;
  if (tunnelled && identityHost !== "") throw configError(TUNNEL_AND_SECOND_HOST);

  const endpoint = (host: string, identity: string): Endpoint => {
    const tls = tlsMaterial(settings, identity);
    return { origin: { scheme: tls === null ? "http" : "https", host, port: dialled.port }, tls };
  };
  const main = endpoint(dialled.host, tunnelFarEnd?.host ?? dialled.host);
  const identity = secondHost === dialled.host ? main : endpoint(secondHost, secondHost);
  const consented = connection.allowInsecureAuth === true;
  if (plaintextRefused({ hosts: [dialled.host, secondHost], tls: main.tls !== null, tunnelled, consented })) {
    throw configError(PLAINTEXT);
  }
  const keyHasDocumentedForm = DOCUMENTED_KEY.test(key);
  return {
    main,
    identity,
    pathPrefix,
    headers: { authorization: `Bearer ${key}`, accept: "application/json", "user-agent": "LibreDB-Studio" },
    // A server may repeat the secret part alone, which the forms of the whole key would not find.
    secretForms: secretForms(keyHasDocumentedForm ? [key, key.split(".")[2] as string] : [key]),
    keyHasDocumentedForm,
  };
}
