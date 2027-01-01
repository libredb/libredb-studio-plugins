/**
 * The connection's fields as the client dials them: the three addresses with the TLS of each, the sign-in, and the one
 * resource a connection may be held to. Everything a connection is refused for is refused here, before a transport
 * exists, and no refusal repeats a secret.
 */
import type { ConnectionFieldValues, TlsSettings } from "@libredb/provider-sdk/calls";
import type { HttpOrigin, TlsMaterial } from "@libredb/provider-sdk/net";
import { type AccountHost, readAccountHost, type Service } from "./account-host";
import { configError, refusedField } from "./errors";
import { plaintextRefused } from "./plaintext";
import type { Resource } from "./requests";
import { looksLikeSas, readSas, type Sas } from "./sas";
import { secretForms } from "./server-text";

export interface ConnectionInput {
  readonly connection: ConnectionFieldValues;
  readonly tls?: TlsSettings | undefined;
}

export interface Application {
  readonly method: "application";
  /** The host of Microsoft Entra ID that hands out its tokens. */
  readonly authority: string;
  readonly tenantId: string;
  readonly clientId: string;
  readonly secret: string;
}

export type SignIn =
  | { readonly method: "key"; readonly key: Buffer }
  | { readonly method: "sas"; readonly sas: Sas }
  | Application
  | { readonly method: "token"; readonly token: string };

export interface ServiceAddress {
  readonly origin: HttpOrigin;
  readonly tls: TlsMaterial | null;
}

export interface ConnectionOptions extends Pick<AccountHost, "account" | "basePath" | "emulator"> {
  readonly services: Readonly<Record<Service, ServiceAddress>>;
  readonly signIn: SignIn;
  /** The one container, table or queue the connection reads, undefined for the whole account. */
  readonly only: Resource | undefined;
  /** Every form of the secret a server's text is searched for before it is quoted. */
  readonly secretForms: readonly string[];
}

const SECRET_MISSING =
  "Enter what the sign-in takes: the account key, the SAS token, the client secret or the access token.";
const SECRET = /^[\x21-\x7e]{1,8192}$/;
const SECRET_FORM =
  "Key, SAS, secret or token holds white space, a character that is not ASCII, or more than 8,192 characters: paste the text alone.";
const UNKNOWN_SIGN_IN = "Sign-in is key, sas, application or token.";

const KEY_BYTES_MIN = 32;
const KEY_BYTES_MAX = 256;
const KEY_FORM = "Account key is base64 text, as the portal shows it under Access keys.";
const KEY_IS_SAS = "This is a SAS and not an account key. Choose SAS token under Sign-in.";

/** The longest token the header of a request has room for, behind the word Bearer. */
export const TOKEN_MAX = 8_192 - "Bearer ".length;
const TOKEN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const TOKEN_FORM =
  "This is no access token. `az account get-access-token --resource https://storage.azure.com/ --query accessToken -o tsv` prints one.";
const TOKEN_IN_THE_CLEAR = "An access token is sent over TLS alone. Choose an SSL mode under SSL / TLS.";

const DIRECTORY_ID = /^[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$/;
const DIRECTORY_ID_FORM = "is an ID such as 00000000-0000-0000-0000-000000000000.";
const CLIENT_ID_MISSING = "Enter Client ID: the application (client) ID of the app registration.";
const TENANT_ID_MISSING = "Enter Tenant ID: the directory (tenant) ID of the app registration.";
const APPLICATION_AT_EMULATOR = "An Entra application signs in at an address in Azure. For Azurite use an account key.";

const ONLY = /^(containers|tables|queues)\/(.*)$/;
const ONLY_FORM =
  "Only this resource is containers/, tables/ or queues/ and one name of at most 63 letters, digits and hyphens.";
const RESOURCES: Readonly<Record<string, { readonly kind: Resource["kind"]; readonly name: RegExp }>> = Object.freeze({
  containers: { kind: "container", name: /^\$?[a-z0-9-]{1,63}$/ },
  tables: { kind: "table", name: /^\$?[A-Za-z0-9]{3,63}$/ },
  queues: { kind: "queue", name: /^\$?[a-z0-9-]{1,63}$/ },
});

const AZURE_UNCHECKED =
  "An address in Azure is reached over TLS with its certificate checked. Choose SSL mode verify-system.";
const PLAINTEXT =
  "Names, data and a SAS would cross the network without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, or tick Connect without TLS.";
const INVALID_SSL_MODE = "Invalid ssl.mode: expected disable, require, verify-system, verify-ca or verify-full";
const CLIENT_PAIR = "Invalid ssl.clientCert and ssl.clientKey: give both or neither";

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function readOnly(value: string): Resource | undefined {
  if (value === "") return undefined;
  const [, list = "", name = ""] = ONLY.exec(value) ?? [];
  const resource = Object.hasOwn(RESOURCES, list) ? RESOURCES[list] : undefined;
  if (resource === undefined || !resource.name.test(name)) throw refusedField(ONLY_FORM);
  return { kind: resource.kind, name };
}

/** The key's bytes: one text of base64 stands for them, so another spelling of it is no key. */
function readKey(secret: string): Buffer {
  const key = Buffer.from(secret, "base64");
  if (key.length >= KEY_BYTES_MIN && key.length <= KEY_BYTES_MAX && key.toString("base64") === secret) return key;
  throw refusedField(looksLikeSas(secret) ? KEY_IS_SAS : KEY_FORM);
}

function directoryId(value: string, field: string, missing: string): string {
  if (value === "") throw refusedField(missing);
  if (!DIRECTORY_ID.test(value)) throw refusedField(`${field} ${DIRECTORY_ID_FORM}`);
  return value;
}

/** The sign-in, and each text of it that is a secret. */
function readSignIn(
  connection: ConnectionFieldValues,
  { authority }: AccountHost,
  only: Resource | undefined,
): { readonly signIn: SignIn; readonly secrets: readonly string[] } {
  const secret = text(connection.password);
  if (secret === "") throw refusedField(SECRET_MISSING);
  if (!SECRET.test(secret)) throw refusedField(SECRET_FORM);
  switch (text(connection.authMethod)) {
    case "":
    case "key":
      return { signIn: { method: "key", key: readKey(secret) }, secrets: [secret] };
    case "sas": {
      const sas = readSas(secret, only);
      // The signature stands in an address with its escapes, whose letters may be large or small.
      const escaped = encodeURIComponent(sas.signature);
      const small = escaped.replace(/%../g, (escape) => escape.toLowerCase());
      return { signIn: { method: "sas", sas }, secrets: [sas.signature, escaped, small] };
    }
    case "application": {
      if (authority === undefined) throw refusedField(APPLICATION_AT_EMULATOR);
      const clientId = directoryId(text(connection.user), "Client ID", CLIENT_ID_MISSING);
      const tenantId = directoryId(text(connection.tenantId), "Tenant ID", TENANT_ID_MISSING);
      return { signIn: { method: "application", authority, tenantId, clientId, secret }, secrets: [secret] };
    }
    case "token":
      if (secret.length > TOKEN_MAX || !TOKEN.test(secret)) throw refusedField(TOKEN_FORM);
      return { signIn: { method: "token", token: secret }, secrets: [secret] };
    default:
      throw refusedField(UNKNOWN_SIGN_IN);
  }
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

/** The TLS an SSL mode yields, without the name it is checked against, or null for none. */
function tlsMaterial(settings: TlsSettings | undefined): Omit<TlsMaterial, "identity"> | null {
  if (settings === undefined) return null;
  const verify = Object.hasOwn(VERIFY_BY_MODE, settings.mode) ? VERIFY_BY_MODE[settings.mode] : undefined;
  if (verify === undefined) throw configError(INVALID_SSL_MODE);
  if (verify === null) return null;
  const pair = { ...pem("cert", settings.clientCert), ...pem("key", settings.clientKey) };
  if (Object.keys(pair).length === 1) throw configError(CLIENT_PAIR);
  return { rejectUnauthorized: settings.rejectUnauthorized ?? verify, ...pem("ca", settings.caCert), ...pair };
}

export function readConnectionOptions({ connection, tls: settings }: ConnectionInput): ConnectionOptions {
  const address = readAccountHost({
    host: connection.host,
    port: connection.port,
    account: text(connection.account),
  });
  const { account, basePath, emulator, hosts } = address;
  const only = readOnly(text(connection.database));
  const { signIn, secrets } = readSignIn(connection, address, only);
  const tls = tlsMaterial(settings);
  if (!emulator && tls?.rejectUnauthorized !== true) throw refusedField(AZURE_UNCHECKED);
  if (signIn.method === "token" && tls === null) throw refusedField(TOKEN_IN_THE_CLEAR);
  const consented = connection.allowInsecureAuth === true;
  if (plaintextRefused({ host: hosts.blob.host, tls: tls !== null, consented })) throw refusedField(PLAINTEXT);
  const at = (service: Service): ServiceAddress => {
    const { host, port } = hosts[service];
    return {
      origin: { scheme: tls === null ? "http" : "https", host, port },
      // An IPv6 address without its brackets, since a certificate writes none.
      tls: tls === null ? null : { ...tls, identity: host.replace(/^\[(.*)\]$/, "$1") },
    };
  };
  return {
    account,
    basePath,
    emulator,
    services: { blob: at("blob"), queue: at("queue"), table: at("table") },
    signIn,
    only,
    secretForms: secretForms(secrets),
  };
}
