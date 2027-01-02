/**
 * An answer held to what was asked for. A server, or a cache in front of it, that answers with something else, even as a
 * success, would put rows before the user that are none of the request's: such an answer is an error and no row.
 */
import { figureOf, isObject, type JsonObject, listOf, memberOf, textOf } from "./answer";
import { notAskedFor } from "./errors";
import { outcomeText } from "./refusals";
import type { RecordRequest, SearchRequest } from "./request";

export type Entry =
  | { readonly is: "match" | "included"; readonly record: JsonObject }
  | { readonly is: "version"; readonly entry: unknown; readonly record: JsonObject | undefined }
  /** A text of the server's about its answer. */
  | { readonly is: "said"; readonly text: string }
  /** A match whose record the server left out. */
  | { readonly is: "bare" };

const OTHER_RECORD = "The server answered with another record than the one that was asked for.";
const OTHER_VERSION = "The server answered with another version than the one that was asked for.";
const OTHER_KIND = "The server answered with a record of a kind that was not asked for.";

const INCLUDE = /^_(?:rev)?include\b/;

/** The part of a Bundle that is there and cannot be read: without it the answer would look like a shorter one. */
function unreadable(bundle: JsonObject): string | undefined {
  const noList = ["entry", "link"].find((name) => !Array.isArray(bundle[name] ?? []));
  if (noList !== undefined) return `${noList} is no list`;
  const next = listOf(bundle, "link").find((each) => memberOf(each, "relation") === "next");
  if (next !== undefined && (textOf(next, "url") ?? "") === "") return "link to the next page has no address";
  return figureOf(bundle.total ?? 0) === undefined ? "total is no number" : undefined;
}

/** The Bundle of `type` in an answer. */
export function bundleOf(body: unknown, type: "searchset" | "history"): JsonObject {
  if (!isObject(body) || body.resourceType !== "Bundle" || body.type !== type) {
    const what = type === "history" ? "the history of a record" : "the result of a search";
    throw notAskedFor(`The server's answer is not ${what}.`);
  }
  const broken = unreadable(body);
  if (broken !== undefined) throw notAskedFor(`The server's answer cannot be read whole: its ${broken}.`);
  return body;
}

/** The text of an entry that is about the answer, whatever mode it has, or undefined for any other. */
const saidIn = (entry: unknown): Entry | undefined => {
  const text = outcomeText(memberOf(entry, "resource"));
  return text === undefined ? undefined : { is: "said", text };
};

export function searchEntries(bundle: JsonObject, { kind, pairs }: SearchRequest): readonly Entry[] {
  const mayInclude = pairs.some(([name]) => INCLUDE.test(name));
  return listOf(bundle, "entry").map((entry): Entry => {
    const said = saidIn(entry);
    if (said !== undefined) return said;
    const record = memberOf(entry, "resource");
    if (!isObject(record)) return { is: "bare" };
    const mode = textOf(memberOf(entry, "search"), "mode");
    const isAsked = record.resourceType === kind;
    if (isAsked && (mode === undefined || mode === "match")) return { is: "match", record };
    const isIncluded = mayInclude && textOf(record, "resourceType") !== undefined;
    if (isIncluded && (mode === undefined || mode === "include")) return { is: "included", record };
    throw notAskedFor(OTHER_KIND);
  });
}

/** Whether `url` names the record `named`, by itself or one of its versions, with or without the base in front. */
const names = (url: string, named: string): boolean => `/${url}/`.includes(`/${named}/`);

export function historyEntries(bundle: JsonObject, { kind, id }: RecordRequest): readonly Entry[] {
  return listOf(bundle, "entry").map((entry): Entry => {
    const said = saidIn(entry);
    if (said !== undefined) return said;
    const record = memberOf(entry, "resource");
    if (isObject(record)) return { is: "version", entry, record: checkRecord(record, { reads: "record", kind, id }) };
    const url = textOf(memberOf(entry, "request"), "url") ?? textOf(entry, "fullUrl");
    if (url !== undefined && !names(url, `${kind}/${id}`)) throw notAskedFor(OTHER_RECORD);
    return { is: "version", entry, record: undefined };
  });
}

/** The record of an answer, where it is the one and the version `request` names. */
export function checkRecord(body: unknown, { reads, kind, id, version }: RecordRequest): JsonObject {
  if (!isObject(body) || body.resourceType !== kind || body.id !== id) throw notAskedFor(OTHER_RECORD);
  if (reads === "version" && textOf(body.meta, "versionId") !== version) throw notAskedFor(OTHER_VERSION);
  return body;
}
