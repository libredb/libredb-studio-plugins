/**
 * Which hosts the package reaches: the ones Databricks serves workspaces from, and no other. The token goes to the
 * host in every request, so a host that is not Databricks' own is refused before a socket exists, and there is no field
 * that lifts the rule.
 *
 * The suffixes are those of Databricks' own clients (its Python SDK v0.180.0 and its drivers) and of the page on
 * account URLs. The addresses customers' own programs answer at, below databricksapps.com, are deliberately not here.
 */
import { configError } from "./errors";

/** What a workspace's own address ends in, by cloud: AWS, then Azure, then Google Cloud. */
const WORKSPACE_SUFFIXES: readonly string[] = Object.freeze([
  ".cloud.databricks.com",
  ".cloud.databricks.us",
  ".cloud.databricks.mil",
  ".azuredatabricks.net",
  ".databricks.azure.us",
  ".databricks.azure.cn",
  ".gcp.databricks.com",
]);
/** What an address all workspaces of an account share ends in, behind one name. */
const ACCOUNT_SUFFIX = ".databricks.com";
/** Names below it that are Databricks' own pages, or the start of a workspace's suffix. */
const NO_ACCOUNTS: ReadonlySet<string> = new Set(["docs", "www", "community", "cloud", "gcp"]);

/** Labels of letters, digits and hyphens, with no hyphen at either end. */
const NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
/** What may stand around the host: what a browser's address bar and the warehouse's page show. */
const TYPED = /^(?:https:\/\/)?([^/?#:@\\\s]+)(?::443)?\/?(?:\?o=(\d{1,20}))?$/i;

const MISSING = "Enter Server hostname: it stands under Connection details of the SQL warehouse. Nothing was sent.";
const NO_WORKSPACE =
  "This is no address of a Databricks workspace. Copy Server hostname from the Connection details of the SQL warehouse. Nothing was sent.";
const CONSOLE = "This is the address of the account console. Use the one of the workspace. Nothing was sent.";

export interface WorkspaceHost {
  readonly host: string;
  /** The workspace's number, where the address names it. */
  readonly workspaceId?: string;
}

/** Whether `host`, in lower case, is an address all workspaces of an account share. */
export function isShared(host: string): boolean {
  if (!host.endsWith(ACCOUNT_SUFFIX)) return false;
  const name = host.slice(0, -ACCOUNT_SUFFIX.length);
  return !name.includes(".") && !NO_ACCOUNTS.has(name);
}

/** Whether `host`, in lower case, is one of Databricks' own; a caller refuses the account console by itself. */
export function isDatabricksHost(host: string): boolean {
  return NAME.test(host) && (WORKSPACE_SUFFIXES.some((suffix) => host.endsWith(suffix)) || isShared(host));
}

/** The host a text of Server hostname names, or the refusal of one that names no workspace. */
export function readWorkspaceHost(typed: string): WorkspaceHost {
  const text = typed.trim();
  if (text === "") throw configError(MISSING);
  const [, name = "", workspaceId] = TYPED.exec(text) ?? [];
  // Only letters of ASCII are lowered into ASCII here: a letter that folds into one is refused by the form.
  const host = /^[\x21-\x7e]*$/.test(name) ? name.toLowerCase() : "";
  if (!isDatabricksHost(host)) throw configError(NO_WORKSPACE);
  if (host.startsWith("accounts.")) throw configError(CONSOLE);
  return { host, ...(workspaceId === undefined ? {} : { workspaceId }) };
}
