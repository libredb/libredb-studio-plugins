/**
 * The paste reader of the connection dialog: Studio calls it on its server with a text that starts with one of the
 * manifest's claims, and it answers the fields it read. It reads the JDBC URL a warehouse's Connection details show
 * and the URL form of Python programs. An https address is typed into Server hostname: its scheme is claimed by another
 * package's reader, and Studio refuses both packages where two claims meet.
 *
 * What it fills passed the rules of the connection itself, so a paste cannot fill what the open would refuse. A
 * parameter it knows and does not apply is named in this module's own spelling and one it does not know is counted, so
 * no text of the paste stands in a sentence: it may hold a token.
 */
import type { ConnectionPasteReader, PasteReading } from "@libredb/provider-sdk/calls";
import { readConnectionOptions } from "./connection-options";
import { DatabricksError } from "./errors";
import { isDatabricksHost, isShared } from "./workspace-host";

const JDBC = "jdbc:databricks://";
const OLDER_JDBC = "jdbc:spark://";
const PYTHON = "databricks://";

/** Parameters of the JDBC URL that fill a field. */
const APPLIED: ReadonlySet<string> = new Set([
  "httppath",
  "conncatalog",
  "connschema",
  "uid",
  "pwd",
  "oauth2clientid",
  "oauth2secret",
  "auth_accesstoken",
]);
/** Parameters that say what the package does anyway. */
const UNDERSTOOD: ReadonlySet<string> = new Set(["transportmode", "authmech", "auth_flow", "ssl", "thrifttransport"]);
/** Parameters that are known and not applied, as a sentence names them. */
const KNOWN: readonly string[] = [
  "UseNativeQuery",
  "EnableArrow",
  "UseThriftClient",
  "RowsFetchedPerBlock",
  "SocketTimeout",
  "LogLevel",
  "LogPath",
  "UserAgentEntry",
  "SSLTrustStore",
  "SSLTrustStorePwd",
  "AllowSelfSignedCerts",
  "UseProxy",
  "ProxyHost",
  "ProxyPort",
  "ProxyUID",
  "ProxyPwd",
];
const NOT_CHECKED = "TLS stays on and the certificate is checked, whatever the URL says.";
const BROWSER = "The URL asks for a sign-in in the browser, which the package does not have: enter a token.";
const USER_AND_PASSWORD =
  "The URL holds a user name and a password, which Databricks no longer takes: enter a personal access token.";
const SCHEMA_ALONE = "The URL names a schema without a catalog, so it was not applied.";

const ANOTHER_HOST =
  "This URL does not name a Databricks workspace. Copy the JDBC URL from the Connection details of the SQL warehouse. Nothing was applied.";

/** What `read` found in one text: its fields, and the parameters behind them by lower-case name. */
interface Parts {
  readonly authority: string;
  readonly path: string;
  readonly parameters: readonly (readonly [name: string, value: string])[];
}

const decoded = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch (error) {
    // A broken escape is the text it is.
    if (error instanceof URIError) return text;
    throw error;
  }
};

/** Splits what stands behind the scheme: an authority, a path, and parameters behind `opens`, apart by `apart`. */
function partsOf(text: string, opens: ";" | "?", apart: ";" | "&"): Parts {
  const at = text.indexOf(opens);
  const address = at === -1 ? text : text.slice(0, at);
  const slash = address.indexOf("/");
  const read = apart === "&" ? decoded : (value: string) => value;
  return {
    authority: slash === -1 ? address : address.slice(0, slash),
    path: slash === -1 ? "" : address.slice(slash + 1),
    parameters: (at === -1 ? "" : text.slice(at + 1))
      .split(apart)
      .filter((each) => each.trim() !== "")
      .map((each) => {
        const equals = each.indexOf("=");
        return equals === -1
          ? ["", ""]
          : [each.slice(0, equals).trim().toLowerCase(), read(each.slice(equals + 1).trim())];
      }),
  };
}

/** The authority's host without the one port there is; another port stays, and is refused with the host. */
const hostOf = (authority: string): string => authority.replace(/:443$/, "").toLowerCase();

const refused = (sentence: string): PasteReading => ({ outcome: "refused", sentence, discardPaste: true });

/** The reading of `fields`, or the refusal of what the connection itself would refuse of them. */
function checked(fields: Readonly<Record<string, string>>, cautions: readonly string[]): PasteReading {
  const { host = "", warehouse = "" } = fields;
  try {
    readConnectionOptions({
      connection: {
        // What a paste may leave for the user to type.
        warehouse: "0".repeat(16),
        password: "x",
        ...(fields.authMethod === "oauth" ? { user: "x" } : {}),
        ...(isShared(host) && !warehouse.includes("?o=") ? { workspaceId: "0" } : {}),
        ...fields,
      },
    });
  } catch (error) {
    if (!(error instanceof DatabricksError)) throw error;
    return refused(error.message);
  }
  return { outcome: "read", fields, notices: [], cautions };
}

/** `Not applied: <names>, and <k> others.`, or none. */
function unapplied(names: readonly string[], others: number): readonly string[] {
  if (names.length === 0 && others === 0) return [];
  const counted = others === 0 ? [] : [`${names.length === 0 ? "" : "and "}${others} other${others === 1 ? "" : "s"}`];
  return [`Not applied: ${[...names, ...counted].join(", ")}.`];
}

/** Whether a value is the place a page leaves for the user's own. */
const isPlace = (value: string): boolean => value === "" || /^<.*>$/.test(value);

function readJdbc(text: string): PasteReading {
  const { authority, path, parameters } = partsOf(text, ";", ";");
  const host = hostOf(authority);
  if (!isDatabricksHost(host)) return refused(ANOTHER_HOST);
  const given = new Map<string, string>();
  const names = new Set<string>();
  let others = 0;
  for (const [name, value] of parameters) {
    if (APPLIED.has(name)) {
      if (!isPlace(value)) given.set(name, value);
    } else if (!UNDERSTOOD.has(name)) {
      const known = KNOWN.find((each) => each.toLowerCase() === name);
      if (known === undefined) others += 1;
      else names.add(known);
    }
  }
  const parameter = (name: string): string | undefined => parameters.find(([each]) => each === name)?.[1];
  const cautions: string[] = [];
  const [mechanism, flow] = [parameter("authmech"), parameter("auth_flow")];
  const [id, secret, passed] = ["oauth2clientid", "oauth2secret", "auth_accesstoken"].map((name) => given.get(name));
  const principal = mechanism === "11" && (flow === "1" || (flow === undefined && secret !== undefined));
  const user = given.get("uid");
  const isUser = user !== undefined && user.toLowerCase() !== "token";
  const password = given.get("pwd");
  if (isUser && !principal) cautions.push(USER_AND_PASSWORD);
  if (mechanism === "11" && flow === "2") cautions.push(BROWSER);
  if (parameter("ssl") === "0") cautions.push(NOT_CHECKED);
  const token = passed ?? (isUser ? undefined : password);
  const credential = principal ? secret : token;

  const catalog = given.get("conncatalog");
  const schema = given.get("connschema") ?? (path === "" ? undefined : path);
  if (catalog === undefined && schema !== undefined && schema !== "default") cautions.push(SCHEMA_ALONE);
  const warehouse = given.get("httppath");
  return checked(
    {
      host,
      ...(warehouse === undefined ? {} : { warehouse }),
      authMethod: principal ? "oauth" : "token",
      ...(principal && id !== undefined ? { user: id } : {}),
      ...(credential === undefined ? {} : { password: credential }),
      ...(catalog === undefined ? {} : { database: catalog, ...(schema === undefined ? {} : { schema }) }),
    },
    [...cautions, ...unapplied([...names], others)],
  );
}

function readPython(text: string): PasteReading {
  const { authority, parameters } = partsOf(text, "?", "&");
  const at = authority.lastIndexOf("@");
  const host = hostOf(authority.slice(at + 1));
  const [user = "", ...secret] = (at === -1 ? "" : authority.slice(0, at)).split(":");
  if (!isDatabricksHost(host) || user.includes("@") || secret.some((each) => each.includes("@"))) {
    return refused(ANOTHER_HOST);
  }
  const given = new Map(parameters);
  const password = decoded(secret.join(":"));
  const [warehouse, database, schema] = ["http_path", "catalog", "schema"].map((name) => given.get(name));
  const others = [...given.keys()].filter((name) => !["http_path", "catalog", "schema"].includes(name)).length;
  const isToken = user.toLowerCase() === "token";
  return checked(
    {
      host,
      ...(warehouse === undefined ? {} : { warehouse }),
      authMethod: "token",
      ...(isToken && !isPlace(password) ? { password } : {}),
      ...(database === undefined ? {} : { database, ...(schema === undefined ? {} : { schema }) }),
    },
    [
      ...(!isToken && password !== "" ? [USER_AND_PASSWORD] : []),
      ...(database === undefined && schema !== undefined ? [SCHEMA_ALONE] : []),
      ...unapplied([], others),
    ],
  );
}

export const pasteReader: ConnectionPasteReader = (text) => {
  const lower = text.toLowerCase();
  if (lower.startsWith(JDBC)) return readJdbc(text.slice(JDBC.length));
  if (lower.startsWith(PYTHON)) return readPython(text.slice(PYTHON.length));
  if (!lower.startsWith(OLDER_JDBC)) return { outcome: "unclaimed" };
  const rest = text.slice(OLDER_JDBC.length);
  return isDatabricksHost(hostOf(partsOf(rest, ";", ";").authority)) ? readJdbc(rest) : { outcome: "unclaimed" };
};
