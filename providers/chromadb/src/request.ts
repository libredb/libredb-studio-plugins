/**
 * The editor's text as one request: a JSON object with one operation of the closed table. The reading is pure, and both
 * the run and the confirmation reader stand on it, so what is confirmed is what is sent.
 *
 * It refuses what the server would pass over or take otherwise than it reads: a member the operation does not have, a
 * key written twice, a `delete` without a condition. Every other value is the server's to judge, and goes to it with
 * the digits that were typed.
 */
import { jsonSize, repeatsAKey } from "@libredb/provider-sdk/values";
import { isObject, type JsonObject, MAX_DEPTH, parseLiteral } from "./answer";
import { isOperation, type OperationName, OPERATIONS } from "./operations";
import { areEmbeddings, refusesDelete, refusesIds, refusesNumbers, refusesRecords } from "./records";
import { refusesName } from "./routes";
import { shownSentence } from "./shown";

export interface EditorRequest {
  readonly operation: OperationName;
  readonly writes: boolean;
  /** The database the text names, or undefined for the connection's. */
  readonly database: string | undefined;
  readonly collection: string;
  /** The most rows of the whole result of a `get`, and the rows left out before its first one. */
  readonly limit?: number;
  readonly offset?: number;
  /** What a row of a read shows beside its id. */
  readonly include: ReadonlySet<string>;
  /** The number of embeddings a `query` sends, and the most rows for each. */
  readonly embeddings: number;
  readonly results: number;
  /** The ids a write names. */
  readonly ids: readonly string[];
  /** The members the server takes in the request's body, each number as it was typed. */
  readonly body: JsonObject;
}

/** The longest text read, which the manifest states for the confirmation too. */
const MAX_TEXT_BYTES = 1_048_576;
const MAX_NAME_SHOWN = 64;
/** The server's own bound of `limit` and `offset`. */
const MAX_COUNT = 4_294_967_295;
const MAX_EMBEDDINGS = 100;
const MAX_RESULTS = 10_000;
const DEFAULT_RESULTS = 10;

const NOT_A_REQUEST = 'The editor takes one JSON request such as {"get": {"collection": "docs"}}.';
const QUERY_TEXTS =
  "query_texts needs an embedding function, which runs in Chroma's client libraries and not in the server. Send the embedding itself in query_embeddings.";
const DELETE_LIMIT = "delete takes no limit, since not every release of Chroma reads it. Name the records in ids.";
const TOO_DEEP = `The JSON request is nested deeper than ${MAX_DEPTH} levels.`;

const refusal = (sentence: string) => ({ refusal: `${sentence} Nothing was sent.` });

/** The parse of `text`, or why it is not read. */
function parsed(text: string): { readonly value: unknown } | { readonly refusal: string } {
  // The text is at most 1 MiB, which bounds its values too, so only its nesting is looked at.
  const { over } = jsonSize(text, { parts: Number.POSITIVE_INFINITY, depth: MAX_DEPTH });
  if (over !== undefined) return refusal(TOO_DEEP);
  try {
    return { value: JSON.parse(text) };
  } catch {
    return refusal(NOT_A_REQUEST);
  }
}

const isWhole = (value: unknown, least: number, most: number): boolean =>
  Number.isSafeInteger(value) && (value as number) >= least && (value as number) <= most;

/** Why the server is not asked for what a read's `members` say, or undefined where it is. */
function refusesRead(operation: "get" | "query", members: JsonObject): string | undefined {
  const has = (name: string) => Object.hasOwn(members, name);
  const { ids, include, limit, offset, query_embeddings: embeddings, n_results: results } = members;
  if (has("ids")) {
    const refused = refusesIds(ids);
    if (refused !== undefined) return refused;
  }
  if (has("include")) {
    const known = ["documents", "metadatas", "embeddings", "uris", ...(operation === "query" ? ["distances"] : [])];
    const list = Array.isArray(include) ? (include as readonly unknown[]) : undefined;
    if (
      list === undefined ||
      !list.every((name) => known.includes(name as string)) ||
      new Set(list).size < list.length
    ) {
      return `include is a list of different names out of ${known.join(", ")}.`;
    }
  }
  if (has("limit") && !isWhole(limit, 1, MAX_COUNT)) return "limit is a whole number from 1 to 4,294,967,295.";
  if (has("offset") && !isWhole(offset, 0, MAX_COUNT)) return "offset is a whole number from 0 to 4,294,967,295.";
  if (operation === "get") return undefined;
  if (!Array.isArray(embeddings) || embeddings.length === 0 || embeddings.length > MAX_EMBEDDINGS) {
    return "query needs query_embeddings, a list of 1 to 100 lists of numbers.";
  }
  if (!areEmbeddings(embeddings)) return "query_embeddings is a list of lists of numbers, none of them empty.";
  const kept = refusesNumbers("query_embeddings", embeddings);
  if (kept !== undefined) return kept;
  if (has("n_results") && !isWhole(results, 1, MAX_RESULTS)) return "n_results is a whole number from 1 to 10,000.";
  return embeddings.length * (has("n_results") ? (results as number) : DEFAULT_RESULTS) > MAX_RESULTS
    ? "A query answers at most 10,000 rows: lower n_results or send fewer embeddings."
    : undefined;
}

function refusesMembers(operation: OperationName, members: JsonObject, typed: JsonObject): string | undefined {
  for (const name of ["where", "where_document"]) {
    if (Object.hasOwn(members, name) && !isObject(members[name])) return `${name} is a JSON object.`;
  }
  switch (operation) {
    case "count":
      return undefined;
    case "get":
    case "query":
      return refusesRead(operation, members);
    case "delete":
      return refusesDelete(members);
    default:
      return refusesRecords(operation, members, typed);
  }
}

export function readRequest(text: string): EditorRequest | { readonly refusal: string } {
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) {
    return refusal("The text is longer than 1 MiB, the most the editor sends.");
  }
  const read = parsed(text);
  if ("refusal" in read) return read;
  const request = read.value;
  if (!isObject(request)) return refusal(NOT_A_REQUEST);
  if (repeatsAKey(text)) return refusal("The JSON request names one member twice.");
  const [entry, ...others] = Object.entries(request);
  if (entry === undefined || others.length > 0) return refusal(NOT_A_REQUEST);
  const [operation, members] = entry;
  if (!isOperation(operation)) {
    const shown = shownSentence(operation.slice(0, MAX_NAME_SHOWN));
    return refusal(
      `${shown} is not an operation of this editor. It takes ${Object.keys(OPERATIONS).join(", ")}, as in {"get": {"collection": "docs"}}.`,
    );
  }
  if (!isObject(members)) return refusal(NOT_A_REQUEST);
  if (Object.hasOwn(members, "query_texts")) return refusal(QUERY_TEXTS);
  if (operation === "delete" && Object.hasOwn(members, "limit")) return refusal(DELETE_LIMIT);
  const { members: known, writes }: { members: readonly string[]; writes: boolean } = OPERATIONS[operation];
  const taken = ["collection", "database", ...known];
  const unknown = Object.keys(members).find((name) => !taken.includes(name));
  if (unknown !== undefined) {
    const shown = shownSentence(unknown.slice(0, MAX_NAME_SHOWN));
    return refusal(`${operation} takes no member ${shown}. It takes ${taken.join(", ")}.`);
  }
  const { collection, database, limit, offset, ids, query_embeddings: embeddings } = members;
  if (typeof collection !== "string") return refusal(`${operation} needs collection, the collection's name as a text.`);
  if (Object.hasOwn(members, "database") && typeof database !== "string") return refusal("database is a text.");
  const outside =
    refusesName("collection", collection) ??
    (typeof database === "string" ? refusesName("database", database) : undefined);
  if (outside !== undefined) return { refusal: outside };
  // The same text again, whose numbers are written as they were typed.
  const typed = (parseLiteral(text) as Readonly<Record<string, JsonObject>>)[operation] as JsonObject;
  const refused = refusesMembers(operation, members, typed);
  if (refused !== undefined) return refusal(refused);
  const { collection: _collection, database: _database, limit: _limit, offset: _offset, ...body } = typed;
  const reads = operation === "get" || operation === "query";
  const include = Object.hasOwn(members, "include")
    ? (members.include as readonly string[])
    : ["documents", "metadatas", ...(operation === "query" ? ["distances"] : [])];
  return {
    operation,
    writes,
    database: database as string | undefined,
    collection,
    ...(typeof limit === "number" ? { limit } : {}),
    ...(typeof offset === "number" ? { offset } : {}),
    include: new Set(reads ? include : []),
    embeddings: operation === "query" ? (embeddings as readonly unknown[]).length : 0,
    results: (members.n_results as number | undefined) ?? DEFAULT_RESULTS,
    ids: writes && Array.isArray(ids) ? (ids as readonly string[]) : [],
    body: {
      ...body,
      ...(reads ? { include } : {}),
      // As a number of its own, since the server takes `5` and not `5.0`.
      ...(operation === "query" ? { n_results: members.n_results ?? DEFAULT_RESULTS } : {}),
    },
  };
}
