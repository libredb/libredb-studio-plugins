/**
 * The connection's fields as the client dials them: the address, its TLS and the key it signs in with. Everything a
 * connection is refused for is refused here, before a transport exists, and no refusal repeats a value.
 *
 * Every rule about the host reads the address the connection is for: through an SSH tunnel the dialled host is this
 * machine, and the certificate is the far end's.
 */
import type { ConnectionFieldValues, TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { type HttpOrigin, httpOrigin, type TlsMaterial, validateHost } from "@libredb/provider-sdk/net";
import { memberOf } from "./answer";
import { configError } from "./errors";
import { plaintextRefused } from "./plaintext";
import { secretForms } from "./server-text";

const DEFAULT_PORT = 8108;

export interface ConnectionInput {
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings | undefined;
  readonly tunnelFarEnd?: TunnelFarEnd | undefined;
}

export interface ConnectionOptions {
  readonly origin: HttpOrigin;
  readonly tls: TlsMaterial | null;
  /** The API key, or an empty text where the connection signs in with nothing. */
  readonly key: string;
  /** The collection a key that may do nothing but search it is tried on, or undefined for none. */
  readonly collection: string | undefined;
  /** Every form of the key a server's text is searched for before it is quoted. */
  readonly secretForms: readonly string[];
}

/** What a key may be: visible ASCII, since it is sent as a header. A scoped key holds its search in itself and is long. */
const KEY = /^[\x21-\x7e]{0,4096}$/;
const MAX_COLLECTION = 512;

const KEY_FORM = "API key takes up to 4,096 printable characters without a blank. Nothing was sent.";
const COLLECTION_FORM = `Collection takes one name of at most ${MAX_COLLECTION} characters. Nothing was sent.`;
const PLAINTEXT =
  "The API key would cross the network without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, use an SSH tunnel, or tick Send the API key without TLS. Nothing was sent.";
const KEY_TRIES =
  "This API key itself sets remote_embedding_num_tries, so the server would send the text of a search to the model of another service. Use a key without it. Nothing was sent.";
const KEY_SETS = (name: string): string =>
  `This API key itself sets ${name}, and the server puts that over what each search here asks for. Use a key without it. Nothing was sent.`;
const INVALID_SSL_MODE = "Invalid ssl.mode: expected disable, require, verify-system, verify-ca or verify-full";
const CLIENT_PAIR = "Invalid ssl.clientCert and ssl.clientKey: give both or neither";

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Where the parameters of a scoped key begin in it: behind its digest and the first characters of its parent. */
const OWN_PARAMETERS = 48;

/** What says which hits a search brings and in which form. A preset may hold any of the others. */
const OF_EACH_SEARCH = ["limit", "offset", "page", "per_page", "group_by", "preset"] as const;

/** The parameters a scoped key holds, or undefined for an ordinary key. */
function ownParameters(key: string): unknown {
  const own = Buffer.from(key, "base64").toString("utf8").slice(OWN_PARAMETERS);
  try {
    return JSON.parse(own);
  } catch {
    // An ordinary key holds none.
    return undefined;
  }
}

/** Refuses a scoped key that would overrule the searches here: the server puts its parameters over those of a search. */
function checkOwnParameters(key: string): void {
  const own = ownParameters(key);
  const tries = memberOf(own, "remote_embedding_num_tries");
  if (tries !== undefined && tries !== 0) throw configError(KEY_TRIES);
  // The server writes the text of a search it counts into a collection.
  const counted = memberOf(own, "enable_analytics");
  if (counted !== undefined && String(counted) !== "false") throw configError(KEY_SETS("enable_analytics"));
  const set = OF_EACH_SEARCH.find((name) => memberOf(own, name) !== undefined);
  if (set !== undefined) throw configError(KEY_SETS(set));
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
  const key = text(connection.password);
  if (!KEY.test(key)) throw configError(KEY_FORM);
  checkOwnParameters(key);
  const collection = text(connection.collection);
  if (collection.length > MAX_COLLECTION) throw configError(COLLECTION_FORM);
  const dialled = httpOrigin("http", connection.host, connection.port ?? DEFAULT_PORT, configError);
  // Without the root's dot, which names the same host and which a certificate does not write.
  const farEnd = (tunnelFarEnd === undefined ? dialled.host : validateHost(tunnelFarEnd.host, configError)).replace(
    /\.$/,
    "",
  );
  const tls = tlsMaterial(settings, farEnd);
  const tunnelled = tunnelFarEnd !== undefined;
  const consented = connection.allowInsecureAuth === true;
  if (key !== "" && plaintextRefused({ host: dialled.host, tls: tls !== null, tunnelled, consented })) {
    throw configError(PLAINTEXT);
  }
  return {
    origin: { ...dialled, scheme: tls === null ? "http" : "https" },
    tls,
    key,
    collection: collection === "" ? undefined : collection,
    secretForms: secretForms([key]),
  };
}
