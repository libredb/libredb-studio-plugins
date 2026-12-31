/**
 * The editor's text as one request: a JSON object with one operation of the closed table. The reading is pure, and both
 * the run and the confirmation reader stand on it, so what is confirmed is what is sent.
 *
 * It refuses a member the operation does not have, a key written twice, and what the package bounds or a write must not
 * hold (documents-form.ts). What else a member may be is the server's to say, whose words name it. What is sent is
 * written from the text's own number literals, so none loses a digit on its way.
 */
import { jsonSize, repeatsAKey } from "@libredb/provider-sdk/values";
import { isObject, isRawNumber, type JsonObject, memberOf, parseLiteral } from "./answer";
import { idOf, inexactIn, refusesDeleteFilter, refusesValue } from "./documents-form";
import { EDITOR_OPERATIONS, HIT_MEMBERS, isOperation, type OperationName } from "./operations";
import { isIndexName, notAnIndexName } from "./routes";
import { shownSentence } from "./shown";

/** A read of documents or a search; `body` is what the text says beside the members named here. */
export interface ReadRequest {
  readonly operation: "documents" | "search";
  readonly writes: false;
  readonly index: string;
  readonly body: JsonObject;
  /** The ids a read of documents names, as they were typed. */
  readonly ids?: readonly unknown[];
  /** The most rows it asks for, or undefined for every one. */
  readonly limit: number | undefined;
  readonly offset: number;
  readonly facets: boolean;
  /** What is said of the request itself beside its answer. */
  readonly notice: string | undefined;
}

export interface TasksRequest {
  readonly operation: "tasks";
  readonly writes: false;
  readonly limit: number;
  readonly params: Readonly<Record<string, string>>;
}

export interface AddRequest {
  readonly operation: "add" | "update";
  readonly writes: true;
  readonly index: string;
  readonly documents: readonly JsonObject[];
}

export interface DeleteRequest {
  readonly operation: "delete";
  readonly writes: true;
  readonly index: string;
  readonly ids?: readonly unknown[];
  readonly filter?: unknown;
}

export type WriteRequest = AddRequest | DeleteRequest;
export type EditorRequest = ReadRequest | TasksRequest | WriteRequest;
type Reading<Read = EditorRequest> = Read | { readonly refusal: string };

/** The longest text read, which the manifest states for the confirmation too. */
const MAX_TEXT_BYTES = 1_048_576;
/** The deepest text read, below what the server stores. */
const MAX_LEVELS = 100;
const MAX_NAME_SHOWN = 64;
const MAX_LIMIT = 10_000;
const MAX_IDS = 1_000;
const MAX_DOCUMENTS = 10_000;
const MAX_TASKS = 1_000;
const DEFAULT_TASKS = 20;
const STATUSES: readonly string[] = ["enqueued", "processing", "succeeded", "failed", "canceled"];

const NOT_A_REQUEST = 'The editor takes one JSON request such as {"search": {"index": "movies", "q": "river"}}.';
const ID_FORM = "a whole number, or a text of 1 to 511 letters, digits, hyphens and underscores";
const NEEDS_VECTOR = "hybrid needs a vector here: without one the server would send the text to its embedder.";

const refusal = (sentence: string) => ({ refusal: `${sentence} Nothing was sent.` });

const isWhole = (value: unknown, least: number, most: number): value is number =>
  Number.isSafeInteger(value) && (value as number) >= least && (value as number) <= most;

/** A number of the text as the double it reads as; anything else is itself. */
const plain = (value: unknown): unknown => (isRawNumber(value) ? Number(value.rawJSON) : value);

const isListOf = (value: unknown, most: number, fits: (item: unknown) => boolean): value is readonly unknown[] =>
  Array.isArray(value) && value.length >= 1 && value.length <= most && value.every(fits);

const count = (value: number): string => value.toLocaleString("en-US");

/** The JSON of `text` with every number as it was typed, or undefined for a text that is none. */
function parsed(text: string): unknown {
  // The text is at most 1 MiB, which bounds its values too, so only its nesting is looked at.
  if (jsonSize(text, { parts: Number.POSITIVE_INFINITY, depth: MAX_LEVELS }).over !== undefined) return undefined;
  try {
    return parseLiteral(text);
  } catch {
    return undefined;
  }
}

/** Why the page of a read is not asked for, or undefined where it is. */
function refusesPage({ limit, offset }: JsonObject, least: number): string | undefined {
  if (limit !== undefined && !isWhole(plain(limit), least, MAX_LIMIT)) {
    return `limit is a whole number from ${least} to ${count(MAX_LIMIT)}. Leave it out to page through every row.`;
  }
  return offset === undefined || isWhole(plain(offset), 0, Number.MAX_SAFE_INTEGER)
    ? undefined
    : "offset is a whole number from 0.";
}

function refusesDocuments(value: JsonObject): string | undefined {
  const { ids } = value;
  if (ids === undefined) return refusesPage(value, 1);
  if (!isListOf(ids, MAX_IDS, (id) => idOf(id) !== undefined)) {
    return `ids is a list of 1 to ${count(MAX_IDS)} ids, each ${ID_FORM}.`;
  }
  const beside = ["limit", "offset", "sort"].find((name) => Object.hasOwn(value, name));
  return beside === undefined ? undefined : `ids names the documents to read. Leave out ${beside}, or leave out ids.`;
}

function refusesSearch(value: JsonObject): string | undefined {
  const { facets, vector, hybrid } = value;
  if (facets !== undefined) {
    if (!isListOf(facets, MAX_IDS, (name) => typeof name === "string")) return "facets is a list of names of fields.";
    const beside = HIT_MEMBERS.find((name) => Object.hasOwn(value, name));
    if (beside !== undefined) {
      return `facets answers the counts alone. Leave out ${beside}, or leave out facets.`;
    }
  }
  if (hybrid !== undefined && hybrid !== null && !(Array.isArray(vector) && vector.length > 0)) return NEEDS_VECTOR;
  return refusesPage(value, 0);
}

function readRead(operation: ReadRequest["operation"], index: string, value: JsonObject): Reading<ReadRequest> {
  const refused = operation === "documents" ? refusesDocuments(value) : refusesSearch(value);
  if (refused !== undefined) return refusal(refused);
  const { index: _index, ids, limit, offset, ...body } = value;
  return {
    operation,
    writes: false,
    index,
    body,
    ...(ids === undefined ? {} : { ids: ids as readonly unknown[] }),
    limit: plain(limit) as number | undefined,
    offset: (plain(offset) as number | undefined) ?? 0,
    facets: value.facets !== undefined,
    notice: inexactIn(value.filter),
  };
}

/** What each list of `tasks` may hold, and the sentence that says so. */
const TASK_LISTS: Readonly<Record<string, readonly [(item: unknown) => boolean, string]>> = {
  uids: [(uid) => isWhole(plain(uid), 0, Number.MAX_SAFE_INTEGER), "numbers of tasks"],
  statuses: [(status) => STATUSES.includes(status as string), STATUSES.join(", ")],
  types: [(type) => typeof type === "string" && /^[A-Za-z]{1,40}$/.test(type), "types such as documentDeletion"],
  indexUids: [(name) => typeof name === "string" && isIndexName(name), "names of indexes"],
};

function readTasks(value: JsonObject): Reading<TasksRequest> {
  const limit = plain(value.limit) ?? DEFAULT_TASKS;
  if (!isWhole(limit, 1, MAX_TASKS)) return refusal(`limit is a whole number from 1 to ${count(MAX_TASKS)}.`);
  const params: Record<string, string> = {};
  for (const [name, [fits, what]] of Object.entries(TASK_LISTS)) {
    const list = value[name];
    if (list === undefined) continue;
    if (!isListOf(list, MAX_TASKS, fits)) {
      return refusal(`${name} is a list of 1 to ${count(MAX_TASKS)} of these: ${what}.`);
    }
    params[name] = list.map((item) => String(plain(item))).join(",");
  }
  return { operation: "tasks", writes: false, limit, params };
}

function readWrite(operation: WriteRequest["operation"], index: string, value: JsonObject): Reading<WriteRequest> {
  if (operation !== "delete") {
    const { documents } = value;
    if (!isListOf(documents, MAX_DOCUMENTS, isObject)) {
      return refusal(`documents is a list of 1 to ${count(MAX_DOCUMENTS)} documents, each an object.`);
    }
    const refused = refusesValue(documents);
    return refused === undefined
      ? { operation, writes: true, index, documents: documents as readonly JsonObject[] }
      : refusal(refused);
  }
  const { ids, filter } = value;
  if ((ids === undefined) === (filter === undefined)) return refusal("delete takes either ids or filter.");
  if (ids !== undefined) {
    return isListOf(ids, MAX_IDS, (id) => idOf(id) !== undefined)
      ? { operation, writes: true, index, ids }
      : refusal(`ids is a list of 1 to ${count(MAX_IDS)} ids, each ${ID_FORM}.`);
  }
  const refused = refusesDeleteFilter(filter);
  return refused === undefined ? { operation, writes: true, index, filter } : refusal(refused);
}

/** Why `operation` does not take the member `name`. */
function notAMember(operation: OperationName, name: string): string {
  if (operation === "search" && (name === "page" || name === "hitsPerPage")) return "Use limit and offset.";
  const shown = shownSentence(name.slice(0, MAX_NAME_SHOWN));
  return `${operation} takes no member ${shown} here. It takes ${EDITOR_OPERATIONS[operation].members.join(", ")}.`;
}

export function readRequest(text: string): Reading {
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) {
    return refusal("The text is longer than 1 MiB, the most the editor sends.");
  }
  const request = parsed(text);
  if (!isObject(request)) return refusal(NOT_A_REQUEST);
  if (repeatsAKey(text)) return refusal("The JSON request names one member twice.");
  const [operation, ...others] = Object.keys(request);
  const value = memberOf(request, operation ?? "");
  if (operation === undefined || others.length > 0 || !isOperation(operation) || !isObject(value)) {
    return refusal(NOT_A_REQUEST);
  }
  const { members }: { members: readonly string[] } = EDITOR_OPERATIONS[operation];
  const unknown = Object.keys(value).find((name) => !members.includes(name));
  if (unknown !== undefined) return refusal(notAMember(operation, unknown));
  if (operation === "tasks") return readTasks(value);
  const { index } = value;
  if (typeof index !== "string") return refusal(`${operation} needs index, the name as a text.`);
  if (!isIndexName(index)) return { refusal: notAnIndexName(index) };
  return operation === "documents" || operation === "search"
    ? readRead(operation, index, value)
    : readWrite(operation, index, value);
}
