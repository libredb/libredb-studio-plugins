/**
 * The connection's fields as the client dials them: the address, its TLS, the path of the bridge, the origin that is
 * sent and the header the connection signs in with. Everything a connection is refused for is refused here, before a
 * transport exists, and no refusal repeats a value.
 *
 * Every rule about the host reads the address the connection is for: through an SSH tunnel the dialled host is this
 * machine, and the certificate is the far end's.
 */
import type { ConnectionFieldValues, TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { type HttpOrigin, httpOrigin, type TlsMaterial, validateHost } from "@libredb/provider-sdk/net";
import { configError } from "./errors";
import { plaintextRefused } from "./plaintext";
import type { Product } from "./product";
import { secretForms } from "./server-text";

const DEFAULT_PORT = 8161;
/** The web address both brokers take requests from where nothing else is configured. */
const DEFAULT_ORIGIN = "http://localhost:8161";

export interface ConnectionInput {
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings | undefined;
  readonly tunnelFarEnd?: TunnelFarEnd | undefined;
}

export interface ConnectionOptions {
  readonly origin: HttpOrigin;
  readonly tls: TlsMaterial | null;
  readonly product: Product;
  /** The whole path of the bridge, without a slash at its end. */
  readonly bridgePath: string;
  /** The value of the Origin header, which the broker compares with its own list. */
  readonly sentOrigin: string;
  /** The broker, the path and the user, which a refused password is kept for; and the password itself. */
  readonly account: string;
  readonly password: string;
  /** The value of the Authorization header. */
  readonly authorization: string;
  /** Every form of the password a server's text is searched for before it is quoted. */
  readonly secretForms: readonly string[];
  /** The forms of it an answer with rows is searched for, and not shown where it holds one. */
  readonly withheld: readonly string[];
}

/** Plain segments, each of characters a URL keeps as they are, and none that names a directory above. */
const BRIDGE_PATH = /^(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._~-]+)+\/?$/;

/** A web address without a path. */
const ORIGIN = /^https?:\/\/(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+)(?::[0-9]{1,5})?$/;

const USER_FORM =
  "User must not hold a colon, which ends the name in Basic sign-in, or a control character. Nothing was sent.";
const pathForm = ({ bridgePath }: Product): string =>
  `Bridge path starts with / and takes a plain path such as ${bridgePath}: no empty, . or .. segment, no space, %, ? or #. Nothing was sent.`;
const ORIGIN_FORM = "Origin is a web address without a path, such as http://localhost:8161. Nothing was sent.";
const PLAINTEXT =
  "The password would cross the network without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, use an SSH tunnel, or tick Send the password without TLS. Nothing was sent.";
const INVALID_SSL_MODE = "Invalid ssl.mode: expected disable, require, verify-system, verify-ca or verify-full";
const CLIENT_PAIR = "Invalid ssl.clientCert and ssl.clientKey: give both or neither";

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

interface SignIn {
  readonly authorization: string;
  /** The password, and the base64 form Basic sign-in sends. */
  readonly secrets: readonly string[];
  readonly withheld: readonly string[];
}

/** The shortest password looked for in the rows of an answer: a message may well hold a shorter word. */
const MIN_WITHHELD = 12;

/** `text` as JSON writes it inside a text. */
const quoted = (text: string): string => JSON.stringify(text).slice(1, -1);

/** The header a user name and a password sign in with. */
function signInOf(product: Product, user: string, password: string): SignIn {
  if (user === "" || password === "") {
    throw configError(`${product.name} needs a user and a password. Nothing was sent.`);
  }
  if (/[:\p{Cc}]/u.test(user)) throw configError(USER_FORM);
  const basic = Buffer.from(`${user}:${password}`, "utf8").toString("base64");
  // As it is, as a text of the answer holds it, and as a text that is JSON itself does: a message may hold one.
  const forms = [basic, ...(password.length < MIN_WITHHELD ? [] : [password])].flatMap((secret) => [
    secret,
    quoted(secret),
    quoted(quoted(secret)),
  ]);
  return { authorization: `Basic ${basic}`, secrets: [password, basic], withheld: [...new Set(forms)] };
}

/** The path of the bridge without a slash at its end. */
function bridgePathOf(product: Product, path: string): string {
  if (path === "") return product.bridgePath;
  if (!BRIDGE_PATH.test(path)) throw configError(pathForm(product));
  return path.replace(/\/$/, "");
}

function sentOriginOf(origin: string): string {
  if (origin === "") return DEFAULT_ORIGIN;
  if (!ORIGIN.test(origin)) throw configError(ORIGIN_FORM);
  return origin;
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

export function readConnectionOptions(input: ConnectionInput, product: Product): ConnectionOptions {
  const { connection, tls: settings, tunnelFarEnd } = input;
  const [user, password] = [text(connection.user), text(connection.password)];
  const signIn = signInOf(product, user, password);
  const bridgePath = bridgePathOf(product, text(connection.apiPath));
  const sentOrigin = sentOriginOf(text(connection.origin));
  const dialled = httpOrigin("http", connection.host, connection.port ?? DEFAULT_PORT, configError);
  // Without the root's dot, which names the same host and which a certificate does not write.
  const farEnd = (tunnelFarEnd === undefined ? dialled.host : validateHost(tunnelFarEnd.host, configError)).replace(
    /\.$/,
    "",
  );
  const tls = tlsMaterial(settings, farEnd);
  const tunnelled = tunnelFarEnd !== undefined;
  const consented = connection.allowInsecureAuth === true;
  if (plaintextRefused({ host: dialled.host, tls: tls !== null, tunnelled, consented })) {
    throw configError(PLAINTEXT);
  }
  return {
    origin: { ...dialled, scheme: tls === null ? "http" : "https" },
    tls,
    product,
    bridgePath,
    sentOrigin,
    account: JSON.stringify([farEnd, tunnelFarEnd?.port ?? dialled.port, bridgePath, user]),
    password,
    authorization: signIn.authorization,
    secretForms: secretForms(signIn.secrets),
    withheld: signIn.withheld,
  };
}
