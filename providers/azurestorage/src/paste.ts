/**
 * The paste reader of the connection dialog, for the connection strings the portal hands out: with a key, with a SAS,
 * and the short one for the emulator.
 *
 * What it fills passed the rules of the connection itself, so a paste cannot fill what the open would refuse. The text
 * holds a secret, so no part of it stands in a sentence.
 */
import type { ConnectionPasteReader, PasteReading } from "@libredb/provider-sdk/calls";
import { type AccountHost, readAccountHost, type Service } from "./account-host";
import { readConnectionOptions } from "./connection-options";
import { AzureError } from "./errors";

const CLAIMS = ["defaultendpointsprotocol=", "blobendpoint=", "usedevelopmentstorage=true"];
const ENDPOINTS: Readonly<Record<Service, string>> = {
  blob: "blobendpoint",
  queue: "queueendpoint",
  table: "tableendpoint",
};
/** What the package finds by itself or does not read. */
const PASSED_OVER =
  /^(?:fileendpoint|developmentstorageproxyuri|(?:blob|queue|table|file)secondaryendpoint|defaultendpointsprotocol)$/;
const READ: ReadonlySet<string> = new Set([
  ...Object.values(ENDPOINTS),
  ...["accountname", "accountkey", "sharedaccesssignature", "endpointsuffix", "usedevelopmentstorage"],
]);
const AZURE = "core.windows.net";

const APART =
  "The addresses of the three services do not belong together. Fill in the fields by hand. Nothing was applied.";
const NO_ACCOUNT = "The text names no account. Fill in the fields by hand. Nothing was applied.";
const TWICE = "The text names one of its parts twice. Nothing was applied.";
const DEVELOPMENT_KEY = "Enter the development key Microsoft publishes for Azurite.";
const ONE_RESOURCE =
  "This SAS is for one container, table or queue. Name it under Only this resource, such as containers/reports.";
const NO_SECRET = "The text holds no key and no SAS. Enter one.";
const HTTP_TO_AZURE = "The text asks for HTTP. An address in Azure is read over TLS, with its certificate checked.";
const OTHERS = "A part of the text is not known here and was not applied.";

/** A key of the right form, for the check of fields whose secret the user types. */
const PLACEHOLDER_KEY = Buffer.alloc(64).toString("base64");

const refused = (sentence: string): PasteReading => ({ outcome: "refused", sentence, discardPaste: true });

/** The parts of the text by their names in small letters, undefined where one is there twice. */
function partsOf(text: string): ReadonlyMap<string, string> | undefined {
  const parts = new Map<string, string>();
  for (const each of text.split(";")) {
    if (each.trim() === "") continue;
    const at = each.indexOf("=");
    const name = each.slice(0, Math.max(at, 0)).trim().toLowerCase();
    if (parts.has(name)) return undefined;
    parts.set(name, each.slice(at + 1).trim());
  }
  return parts;
}

/** An address of the text, as the fields a user would type for it. */
interface Address {
  readonly host: string;
  readonly port: string;
  readonly isHttp: boolean;
  /** The account at the beginning of its path, as an emulator's address has it. */
  readonly account: string;
}

function addressOf(text: string): Address | undefined {
  if (!URL.canParse(text)) return undefined;
  const { protocol, hostname, port, pathname } = new URL(text);
  if (protocol !== "https:" && protocol !== "http:") return undefined;
  const isHttp = protocol === "http:";
  return { host: hostname, port: port || (isHttp ? "80" : "443"), isHttp, account: pathname.replaceAll("/", "") };
}

/** The address the text leads to, undefined for one whose services do not stand where the package looks for them. */
function readAddress(parts: ReadonlyMap<string, string>): { at: Address; read: AccountHost } | undefined {
  const name = parts.get("accountname") ?? "";
  const written = parts.get(ENDPOINTS.blob);
  const at = addressOf(
    written ??
      `${parts.get("defaultendpointsprotocol") ?? "https"}://${name}.blob.${parts.get("endpointsuffix") ?? AZURE}`,
  );
  if (at === undefined) return undefined;
  const read = readAccountHost({ host: at.host, port: Number(at.port), account: at.account });
  const isApart = (Object.entries(ENDPOINTS) as [Service, string][]).some(([service, endpoint]) => {
    const text = parts.get(endpoint);
    if (text === undefined) return false;
    const other = addressOf(text);
    const { host, port } = read.hosts[service];
    return (
      other?.host !== host || Number(other.port) !== port || other.account !== at.account || other.isHttp !== at.isHttp
    );
  });
  // Without its account in the path such an address is one of an account in Azure under a name of its own.
  const hasAccount = read.emulator ? at.account !== "" : true;
  return isApart || !hasAccount || (name !== "" && name !== read.account) ? undefined : { at, read };
}

/** What the secret of the text fills, and what is left to enter. */
function readSecret(parts: ReadonlyMap<string, string>) {
  const [key, sas] = [parts.get("accountkey"), parts.get("sharedaccesssignature")];
  if (key !== undefined || sas === undefined) {
    return {
      fields: { authMethod: "key", ...(key === undefined ? {} : { password: key }) },
      notices: key === undefined ? [NO_SECRET] : [],
      only: undefined,
    };
  }
  const written = new URLSearchParams(sas.replace(/^\?/, ""));
  const table = written.get("tn");
  const fields = { authMethod: "sas", password: sas };
  if (written.has("ss")) return { fields, notices: [], only: undefined };
  return table === null
    ? { fields, notices: [ONE_RESOURCE], only: "containers/reports" }
    : { fields: { ...fields, database: `tables/${table}` }, notices: [], only: undefined };
}

function read(parts: ReadonlyMap<string, string>): PasteReading {
  if (parts.get("usedevelopmentstorage")?.toLowerCase() === "true") {
    const fields = { host: "localhost", port: "10000", authMethod: "key", sslMode: "disable" };
    return { outcome: "read", fields, notices: [DEVELOPMENT_KEY], cautions: [] };
  }
  if (!parts.has("accountname") && !parts.has(ENDPOINTS.blob)) return refused(NO_ACCOUNT);
  const address = readAddress(parts);
  if (address === undefined) return refused(APART);
  const { at, read: account } = address;
  const secret = readSecret(parts);
  const mode = account.emulator && at.isHttp ? "disable" : "verify-system";
  const fields = {
    host: at.host,
    port: account.emulator || !at.isHttp ? at.port : "443",
    ...(account.emulator ? { account: account.account } : {}),
    ...secret.fields,
  };
  readConnectionOptions({
    connection: {
      password: PLACEHOLDER_KEY,
      // Whether data may cross the network in the clear is for the user to say, in the dialog.
      allowInsecureAuth: true,
      ...(secret.only === undefined ? {} : { database: secret.only }),
      ...fields,
      port: Number(fields.port),
    },
    tls: { mode },
  });
  const others = [...parts.keys()].some((name) => !READ.has(name) && !PASSED_OVER.test(name));
  return {
    outcome: "read",
    fields: { ...fields, sslMode: mode },
    notices: secret.notices,
    cautions: [...(at.isHttp && !account.emulator ? [HTTP_TO_AZURE] : []), ...(others ? [OTHERS] : [])],
  };
}

export const azurePaste: ConnectionPasteReader = (text) => {
  const lower = text.toLowerCase();
  if (!CLAIMS.some((claim) => lower.startsWith(claim))) return { outcome: "unclaimed" };
  const parts = partsOf(text);
  if (parts === undefined) return refused(TWICE);
  try {
    return read(parts);
  } catch (error) {
    if (!(error instanceof AzureError)) throw error;
    return refused(error.message);
  }
};
