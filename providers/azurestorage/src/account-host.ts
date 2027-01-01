/**
 * The address in Host read as what it stands for: an account of Azure, whose blobs, queues and tables answer under
 * three names beside each other, or an emulator, which answers under one name on three ports and has the account at the
 * beginning of each path. Nothing of it is asked of a server.
 */
import { validateHost, validatePort } from "@libredb/provider-sdk/net";
import { configError, refusedField } from "./errors";

export type Service = "blob" | "queue" | "table";

export interface AccountHost {
  /** The name the account key signs for. */
  readonly account: string;
  /** What stands before every path, without a slash at its end; empty at an address in Azure. */
  readonly basePath: string;
  readonly emulator: boolean;
  /** The host that hands an application its tokens, for an address in Azure. */
  readonly authority: string | undefined;
  readonly hosts: Readonly<Record<Service, { readonly host: string; readonly port: number }>>;
}

const GLOBAL_AUTHORITY = "login.microsoftonline.com";

/** The clouds by the end of their addresses, as Microsoft's Azure CLI lists them, each with its sign-in host. */
const CLOUDS: Readonly<Record<string, string>> = Object.freeze({
  "core.windows.net": GLOBAL_AUTHORITY,
  "core.usgovcloudapi.net": "login.microsoftonline.us",
  "core.chinacloudapi.cn": "login.partner.microsoftonline.cn",
  "core.sovcloud-api.fr": "login.sovcloud-identity.fr",
  "core.sovcloud-api.de": "login.sovcloud-identity.de",
  // An account made with a DNS zone.
  "storage.azure.net": GLOBAL_AUTHORITY,
});

/** The services whose name an address of an account may hold; `dfs` is the one for directories over the same blobs. */
const SERVICE_LABELS: ReadonlySet<string> = new Set(["blob", "queue", "table", "dfs"]);
const OTHER_ADDRESSES: Readonly<Record<string, string>> = Object.freeze({ file: "file share", web: "website" });
const ACCOUNT = /^[a-z0-9]{3,24}$/;
const SECONDARY = "-secondary";
const ZONE = /^z[0-9]{1,2}$/;

const AZURE_PORT = 443;
const EMULATOR_PORT = 10_000;
/** The account every emulator has. */
const EMULATOR_ACCOUNT = "devstoreaccount1";
const EMULATOR_PORT_MAX = 65_533;

const ACCOUNT_NAME_FORM = "Account name is 3 to 24 lower-case letters and digits.";
const PORT_TOO_HIGH = `Port is at most ${EMULATOR_PORT_MAX} here: queues and tables are read on the two ports after it.`;
const UNKNOWN_CLOUD =
  "This looks like an address of Azure Storage in a cloud this version does not know. It knows core.windows.net, core.usgovcloudapi.net, core.chinacloudapi.cn, core.sovcloud-api.fr and core.sovcloud-api.de.";
const HOST_MISSING = "Enter Host: the account's address for blobs, such as myaccount.blob.core.windows.net.";
const HOST_ACCOUNT_FORM = "The account in Host is not 3 to 24 lower-case letters and digits.";

/** The account an address's first label names, or a word that stands for it. */
const shownAccount = (label: string | undefined): string =>
  label !== undefined && ACCOUNT.test(label) ? label : "myaccount";

/** What stands before the service's name in an address, the service's name and what stands after it. */
interface AzureAddress {
  readonly account: string;
  readonly before: string;
  readonly suffix: string;
}

/** `host` as an address in Azure, or undefined for any other host. */
function azureAddress(host: string): AzureAddress | undefined {
  const labels = host.split(".");
  if (labels.includes("privatelink")) {
    throw refusedField(
      `Enter the account's usual address without privatelink, such as ${shownAccount(labels[0])}.blob.core.windows.net: inside the network it leads to the private endpoint.`,
    );
  }
  const suffix = Object.keys(CLOUDS).find((each) => host === each || host.endsWith(`.${each}`));
  const zoned = ZONE.test(labels[1] ?? "");
  const service = labels[zoned ? 2 : 1] ?? "";
  if (suffix === undefined) {
    if (SERVICE_LABELS.has(service)) throw refusedField(UNKNOWN_CLOUD);
    return undefined;
  }
  const [first = ""] = labels;
  const before = labels.slice(0, zoned ? 2 : 1).join(".");
  const other = Object.hasOwn(OTHER_ADDRESSES, service) ? OTHER_ADDRESSES[service] : undefined;
  if (other !== undefined) {
    throw refusedField(
      `This address is the account's ${other}. Enter its address for blobs, such as ${shownAccount(first)}.blob.${suffix}.`,
    );
  }
  if (!SERVICE_LABELS.has(service) || host !== `${before}.${service}.${suffix}`) {
    throw refusedField(`Enter the account's address for blobs, such as myaccount.blob.${suffix}.`);
  }
  const account = first.endsWith(SECONDARY) ? first.slice(0, -SECONDARY.length) : first;
  if (!ACCOUNT.test(account)) throw refusedField(HOST_ACCOUNT_FORM);
  return { account, before, suffix };
}

export function readAccountHost(fields: {
  readonly host: unknown;
  readonly port: unknown;
  readonly account: string | undefined;
}): AccountHost {
  // Without the root's dot, which names the same host and which a certificate does not write.
  if (fields.host === undefined || fields.host === "") throw refusedField(HOST_MISSING);
  const host = validateHost(fields.host, configError).replace(/\.$/, "");
  const azure = azureAddress(host);
  const named = fields.account ?? "";
  if (azure !== undefined) {
    const { account, before, suffix } = azure;
    if (named !== "") throw refusedField(`Host names the account ${account}. Clear Account name.`);
    const port = validatePort(fields.port ?? AZURE_PORT, configError);
    const at = (service: Service) => ({ host: `${before}.${service}.${suffix}`, port });
    return {
      account,
      basePath: "",
      emulator: false,
      authority: CLOUDS[suffix],
      hosts: { blob: at("blob"), queue: at("queue"), table: at("table") },
    };
  }
  const account = named === "" ? EMULATOR_ACCOUNT : named;
  if (!ACCOUNT.test(account)) throw refusedField(ACCOUNT_NAME_FORM);
  const port = validatePort(fields.port ?? EMULATOR_PORT, configError);
  if (port > EMULATOR_PORT_MAX) throw refusedField(PORT_TOO_HIGH);
  return {
    account,
    basePath: `/${account}`,
    emulator: true,
    authority: undefined,
    hosts: { blob: { host, port }, queue: { host, port: port + 1 }, table: { host, port: port + 2 } },
  };
}
