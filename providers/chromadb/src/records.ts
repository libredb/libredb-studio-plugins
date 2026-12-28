/**
 * The rules of the records a write sends and of what a `delete` names. The server answers some requests with success
 * and does not do what the text says, such as a list with one id twice, so these are refused before anything is sent;
 * every other value is the server's to judge.
 */
import { isObject, isRawNumber, type JsonObject } from "./answer";
import type { OperationName } from "./operations";

const MAX_IDS = 1_000;
const IDS_FORM = "ids is a list of 1 to 1,000 texts of at least one character.";
const PAST_64_BITS =
  "metadatas holds a whole number past 64 bits, which the server would keep as a rounded decimal. Write it as a text.";
/** What 1.0.0 reads as any text or any character, and what ends a text for every release. */
const PATTERN = /[%_\0]/;
const NO_PATTERN =
  "delete takes no %, _ or U+0000 in the text of a document, since not every release of Chroma reads them as they are written. Read the records, and delete them by ids.";
const NO_CONDITION = "delete needs ids, or a where or where_document that names a condition.";

/** The longest text of a whole number of 64 bits, its sign included. */
const MAX_DIGITS = 20;

/** Why `ids` is not sent, or undefined where it is. */
export function refusesIds(ids: unknown): string | undefined {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_IDS) return IDS_FORM;
  return ids.every((id) => typeof id === "string" && id !== "") ? undefined : IDS_FORM;
}

/** Whether `value` is a list of lists of numbers, none empty. */
export const areEmbeddings = (value: readonly unknown[]): boolean =>
  value.every(
    (each) => Array.isArray(each) && each.length > 0 && each.every((component) => typeof component === "number"),
  );

/** Why embeddings are not sent whose numbers the server could not keep, or undefined where it can. */
export const refusesNumbers = (name: string, embeddings: readonly unknown[]): string | undefined =>
  (embeddings as readonly (readonly number[] | null)[]).some(
    (each) => each?.some((component) => !Number.isFinite(Math.fround(component))) === true,
  )
    ? `${name} holds a number past 32 bit floats, in which the server keeps them.`
    : undefined;

const textOrNull = (value: unknown): boolean => typeof value === "string" || value === null;

/** What each list beside `ids` holds, and the sentence for one that holds something else. */
const LISTS = {
  embeddings: { form: "embeddings is a list of lists of numbers, none of them empty.", holds: areEmbeddings },
  documents: {
    form: "documents is a list of texts or null.",
    holds: (list: readonly unknown[]) => list.every(textOrNull),
  },
  metadatas: {
    form: "metadatas is a list of JSON objects or null.",
    holds: (list: readonly unknown[]) => list.every((each) => each === null || isObject(each)),
  },
  uris: { form: "uris is a list of texts or null.", holds: (list: readonly unknown[]) => list.every(textOrNull) },
} as const;

/** Whether a whole number in `value`, whose numbers are the literals that were typed, does not fit 64 bits. */
function holdsLargeInteger(value: unknown): boolean {
  if (isRawNumber(value)) {
    const literal = value.rawJSON;
    if (!/^-?\d+$/.test(literal)) return false;
    if (literal.length > MAX_DIGITS) return true;
    const whole = BigInt(literal);
    return BigInt.asIntN(64, whole) !== whole;
  }
  return typeof value === "object" && value !== null && Object.values(value).some(holdsLargeInteger);
}

/** Why the records in `members` are not sent; `typed` is the same with each number as it was typed. */
export function refusesRecords(operation: OperationName, members: JsonObject, typed: JsonObject): string | undefined {
  const { ids } = members;
  const refused = refusesIds(ids);
  if (refused !== undefined) return refused;
  const count = (ids as readonly string[]).length;
  if (new Set(ids as readonly string[]).size < count) return "ids names a record twice.";
  if (operation !== "update" && !Array.isArray(members.embeddings)) {
    return `${operation} needs embeddings, one list of numbers for each of ids: the server does not make them from documents.`;
  }
  const given = Object.keys(LISTS).filter((name) => Object.hasOwn(members, name)) as (keyof typeof LISTS)[];
  if (given.length === 0) return "update needs embeddings, documents, metadatas or uris beside ids.";
  for (const name of given) {
    const list = members[name];
    const { form, holds } = LISTS[name];
    if (!Array.isArray(list)) return form;
    if (list.length !== count) return `${name} must have one entry for each of ids.`;
    // An update leaves the embedding of an entry that is null as it is.
    const checked = name === "embeddings" && operation === "update" ? list.filter((each) => each !== null) : list;
    if (!holds(checked)) return form;
  }
  const kept = Array.isArray(members.embeddings) ? refusesNumbers("embeddings", members.embeddings) : undefined;
  if (kept !== undefined) return kept;
  return holdsLargeInteger(typed.metadatas) ? PAST_64_BITS : undefined;
}

/**
 * Whether a filter leaves a condition out where one may stand: an object without a member or a `$and` or `$or` without
 * an entry, at any depth, a `$nin` of nothing, and an empty text that a document is asked to hold.
 */
function lacksCondition(filter: unknown, ofDocument: boolean): boolean {
  if (Array.isArray(filter)) return filter.some((each) => lacksCondition(each, ofDocument));
  if (!isObject(filter)) return false;
  const members = Object.entries(filter);
  return (
    members.length === 0 ||
    members.some(([name, value]) => {
      if (name === "$and" || name === "$or" || name === "$nin") {
        if (Array.isArray(value) && value.length === 0) return true;
      }
      if (ofDocument && value === "") return true;
      return lacksCondition(value, ofDocument || name === "#document");
    })
  );
}

/** Whether a filter asks a document for a text that a release reads as another one. A regular expression has `%` and `_`. */
function holdsPattern(filter: unknown, ofDocument: boolean): boolean {
  if (Array.isArray(filter)) return filter.some((each) => holdsPattern(each, ofDocument));
  if (!isObject(filter)) return false;
  return Object.entries(filter).some(([name, value]) => {
    if (!ofDocument || typeof value !== "string") return holdsPattern(value, ofDocument || name === "#document");
    return name === "$regex" || name === "$not_regex" ? value.includes("\0") : PATTERN.test(value);
  });
}

/** Why a `delete` of what `members` name is not sent, or undefined where it is. */
export function refusesDelete(members: JsonObject): string | undefined {
  const { ids } = members;
  const has = (name: string) => Object.hasOwn(members, name);
  if (has("ids")) {
    const refused = refusesIds(ids);
    if (refused !== undefined) return refused;
    if (new Set(ids as readonly string[]).size < (ids as readonly string[]).length) return "ids names a record twice.";
  }
  const filters = ["where", "where_document"].filter(has);
  if (!has("ids") && filters.length === 0) return NO_CONDITION;
  if (filters.some((name) => lacksCondition(members[name], name === "where_document"))) return NO_CONDITION;
  return filters.some((name) => holdsPattern(members[name], name === "where_document")) ? NO_PATTERN : undefined;
}
