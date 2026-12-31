/**
 * What an answer that is an error becomes. Harper answers each as an object with the member `error`, and for a role
 * that lacks a right it lists what is missing. Nothing else of an answer is ever quoted.
 */
import { isObject, type JsonObject, memberAt } from "./answer";
import { asSentence, HarperError, notHarper, unsettled } from "./errors";
import { serverText } from "./server-text";

/** The longest text of the server a sentence quotes. */
const MAX_QUOTED = 2_000;
/** The most things a role lacks that a sentence names. */
const MAX_NAMED = 5;

const LOGIN_REFUSED = "The server refused the user or the password.";
const NOT_FOUND_OR_SEEN = "It is not there, or this user may not see it.";
const NOT_AUTHORIZED = "The role of this user does not allow this.";
const OTHER_VERSION = "This server does not know an operation this package needs. It was made for Harper 5.";
/** What is said behind the one sentence Harper has for many failures of a SELECT. */
export const SAYS_NO_MORE =
  "Harper says no more than this. An attribute named like a word of SQL, or a form of SELECT its documents do not list, answers so.";

/** A text that is not the package's as a sentence quotes it: the one place each of them passes. */
export function quotedText(text: string, secretForms: readonly string[]): string {
  return serverText(text, secretForms).slice(0, MAX_QUOTED);
}

const listAt = (body: JsonObject, name: string): readonly unknown[] => {
  const list = memberAt(body, name);
  return Array.isArray(list) ? list : [];
};

/** What the role lacks on one table, where `item` says so. */
function lackingOn(item: unknown): string | undefined {
  const [database, table, rights] = ["schema", "table", "required_table_permissions"].map((name) =>
    memberAt(item, name),
  );
  if (typeof database !== "string" || typeof table !== "string") return undefined;
  const of = (names: unknown): string => (Array.isArray(names) ? names.map(String).join(", ") : "");
  const attributes = listOfAttributes(memberAt(item, "required_attribute_permissions"));
  const lacks = [of(rights), attributes].filter((words) => words !== "").join(", ");
  return `The role of this user lacks ${lacks === "" ? "a right" : lacks} on ${database}.${table}`;
}

/** The rights that are missing on single attributes. */
function listOfAttributes(attributes: unknown): string {
  if (!Array.isArray(attributes)) return "";
  return attributes
    .slice(0, MAX_NAMED)
    .flatMap((attribute) => {
      const [name, rights] = [memberAt(attribute, "attribute_name"), memberAt(attribute, "required_permissions")];
      if (typeof name !== "string") return [];
      return [`${Array.isArray(rights) ? rights.map(String).join(", ") : "a right"} for ${name}`];
    })
    .join(", ");
}

/** The sentences of a refusal that names what is missing: what is not there first. */
function missingIn(body: JsonObject, secretForms: readonly string[]): string {
  const absent = listAt(body, "invalid_schema_items").filter((item) => typeof item === "string");
  const lacking = listAt(body, "unauthorized_access").flatMap((item) => {
    const words = typeof item === "string" ? item : lackingOn(item);
    return words === undefined ? [] : [words];
  });
  const named = [...absent, ...lacking];
  const said = named.slice(0, MAX_NAMED).map((words) => asSentence(quotedText(words, secretForms)));
  if (named.length > MAX_NAMED) said.push(`And ${named.length - MAX_NAMED} more.`);
  if (absent.length > 0) said.push(NOT_FOUND_OR_SEEN);
  return said.length === 0 ? NOT_AUTHORIZED : said.join(" ").slice(0, MAX_QUOTED);
}

/** The failure of an answer whose status is no success, `body` being its JSON. */
export function refusalOf(status: number, body: unknown, secretForms: readonly string[]): HarperError {
  const words = memberAt(body, "error");
  if (!isObject(body) || typeof words !== "string") return notHarper();
  const said = asSentence(quotedText(words, secretForms));
  switch (status) {
    case 401:
      return new HarperError("authentication", words === "Login failed" ? LOGIN_REFUSED : said);
    case 403:
      return new HarperError("permission", missingIn(body, secretForms));
    case 400:
      return /^Operation '\w{1,100}' not found$/.test(words)
        ? new HarperError("connection", OTHER_VERSION)
        : new HarperError("query", said);
    case 404:
      return new HarperError("query", said);
    default:
      // It reads the names of a statement before it runs any of it.
      if (words.startsWith("unknown column ")) return new HarperError("query", said);
      return unsettled(
        "database",
        words.startsWith("There was a problem performing this search") ? `${said} ${SAYS_NO_MORE}` : said,
      );
  }
}
