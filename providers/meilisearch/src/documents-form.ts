/**
 * What the documents, the ids and the filter of a request may hold, by what the server keeps and compares: a whole
 * number is kept from -2^63 to 2^64-1 and becomes a fraction past them, a filter compares numbers as doubles, and `7`
 * and `"7"` are one id. Every number is read as it was typed, digits alone being a whole one.
 */
import { isObject, isRawNumber, type JsonObject } from "./answer";
import { shownSentence } from "./shown";

const WHOLE = /^(-?)(\d+)$/;
const TEXT_ID = /^[A-Za-z0-9_-]{1,511}$/;
const MAX_SHOWN = 40;

/** The largest whole number below zero, without its sign, and the largest above it. */
const LEAST = "9223372036854775808";
const MOST = "18446744073709551615";
/** The largest whole number up to which a double tells each from the next. */
const EXACT = String(Number.MAX_SAFE_INTEGER);

/** Whether the digits `left` stand for more than `right` does, which has no zero in front. */
function exceeds(left: string, right: string): boolean {
  const digits = left.replace(/^0+/, "");
  return digits.length === right.length ? digits > right : digits.length > right.length;
}

const cut = (digits: string): string => digits.slice(0, MAX_SHOWN);

/** Whether `literal` is a whole number the server keeps every digit of. */
function isKept(literal: string): boolean {
  const [, sign, digits] = WHOLE.exec(literal) ?? [];
  // The server reads a zero with a sign as the fraction -0.0.
  return digits !== undefined && literal !== "-0" && !exceeds(digits, sign === "-" ? LEAST : MOST);
}

/** The text the server knows a document by, or undefined for a value that is no id: `7` and `"7"` are one. */
export function idOf(value: unknown): string | undefined {
  if (typeof value === "string") return TEXT_ID.test(value) ? value : undefined;
  if (Number.isSafeInteger(value) && !Object.is(value, -0)) return String(value);
  return isRawNumber(value) && isKept(value.rawJSON) ? value.rawJSON : undefined;
}

/** What `document` holds under `name`, whose dots may lead into its objects as the server's names do. */
export function valueAt(document: JsonObject, name: string): unknown {
  if (Object.hasOwn(document, name)) return document[name];
  for (let dot = name.indexOf("."); dot !== -1; dot = name.indexOf(".", dot + 1)) {
    const head = name.slice(0, dot);
    const inner = Object.hasOwn(document, head) ? document[head] : undefined;
    const found = isObject(inner) ? valueAt(inner, name.slice(dot + 1)) : undefined;
    if (found !== undefined) return found;
  }
  return undefined;
}

const HALF_PAIR = "A text here holds half of a surrogate pair, which is no character. Write the whole character.";

function refusesNumber(literal: string): string | undefined {
  if (!WHOLE.test(literal)) {
    return Number.isFinite(Number(literal)) ? undefined : `The number ${cut(literal)} is larger than a number may be.`;
  }
  return literal === "-0" || isKept(literal)
    ? undefined
    : `Whole numbers are kept from -2^63 to 2^64-1. Write ${cut(literal)} as a text.`;
}

/** Why `value`, a part of a document as it was typed, is not sent, or undefined where it is. */
export function refusesValue(value: unknown): string | undefined {
  if (typeof value === "string") return value.isWellFormed() ? undefined : HALF_PAIR;
  if (isRawNumber(value)) return refusesNumber(value.rawJSON);
  if (typeof value !== "object" || value === null) return undefined;
  for (const [name, member] of Object.entries(value)) {
    const refused = (name.isWellFormed() ? undefined : HALF_PAIR) ?? refusesValue(member);
    if (refused !== undefined) return refused;
  }
  return undefined;
}

/** Every text of a filter, which is one or lists of them. */
function* textsOf(filter: unknown): Generator<string> {
  if (typeof filter === "string") yield filter;
  if (Array.isArray(filter)) for (const each of filter) yield* textsOf(each);
}

/** What is said of a number in `filter` that a double cannot tell from the next, wherever it stands there. */
export function inexactIn(filter: unknown): string | undefined {
  for (const text of textsOf(filter)) {
    for (const [digits] of text.matchAll(/\d+/g)) {
      if (exceeds(digits, EXACT)) {
        return `A filter compares numbers as doubles, so numbers near ${cut(digits)} match as well.`;
      }
    }
  }
  return undefined;
}

const NO_CONDITION = "delete needs ids, or a filter that names a condition.";

/** Whether `filter` is a text, or a list of texts and lists, and each of them says something. */
function isCondition(filter: unknown): boolean {
  if (typeof filter === "string") return filter.trim() !== "";
  return Array.isArray(filter) && filter.length > 0 && filter.every(isCondition);
}

/** Why no document is deleted by `filter`, or undefined where the server may decide which. */
export function refusesDeleteFilter(filter: unknown): string | undefined {
  if (!isCondition(filter)) return NO_CONDITION;
  const inexact = inexactIn(filter);
  return inexact === undefined ? undefined : `${inexact} Name the documents in ids.`;
}

/** Why `documents` are not written to an index with this primary key, or undefined where they are. */
export function refusesIds(documents: readonly JsonObject[], primaryKey: string): string | undefined {
  const shownKey = shownSentence(primaryKey);
  const seen = new Set<string>();
  for (const [at, document] of documents.entries()) {
    const value = valueAt(document, primaryKey);
    const which = `Document ${(at + 1).toLocaleString("en-US")}`;
    if (value === undefined) return `${which} has no ${shownKey}, the primary key of this index.`;
    const id = idOf(value);
    if (id === undefined) {
      return `${which} has a ${shownKey} that is no id: a whole number, or a text of 1 to 511 letters, digits, hyphens and underscores.`;
    }
    if (seen.has(id)) return `documents holds the id ${id} twice. Name each document once.`;
    seen.add(id);
  }
  return undefined;
}
