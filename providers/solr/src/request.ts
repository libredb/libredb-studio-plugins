/**
 * The editor's text as one request: a JSON object with one operation of the closed table. The reading is pure, and both
 * the run and the confirmation reader stand on it, so what is confirmed is what is sent.
 *
 * It refuses what the server would ignore or take otherwise than it reads: a member the operation does not have, a key
 * written twice, a parameter outside the closed list. The query itself is the server's to judge. What is sent is
 * written from the text's own number literals, so none loses a digit on its way.
 */
import { jsonSize, repeatsAKey } from "@libredb/provider-sdk/values";
import { ANSWER_MAX_DEPTH, isObject, isRawNumber, type JsonObject, parseLiteral } from "./answer";
import { EDITOR_OPERATIONS, isEditorOperation, isParameter } from "./operations";
import { isCollectionName, notACollectionName } from "./routes";
import { shownSentence } from "./shown";

export interface QueryRequest {
  readonly operation: "query";
  readonly writes: false;
  readonly collection: string;
  readonly body: JsonObject;
  /** The most documents it asks for, or undefined for a read of every match. */
  readonly limit: number | undefined;
  readonly facets: boolean;
}

export interface WriteRequest {
  readonly operation: "add" | "delete" | "commit";
  readonly writes: true;
  readonly collection: string;
  readonly body: unknown;
  /** The parameters that say when the write is seen. */
  readonly options: Readonly<Record<string, string>>;
  /** The documents or ids it names, or undefined where the server alone counts them. */
  readonly documents?: number;
  /** The query of a delete by query. */
  readonly query?: string;
}

export type EditorRequest = QueryRequest | WriteRequest;
type Reading = EditorRequest | { readonly refusal: string };

/** The longest text read, which the manifest states for the confirmation too. */
const MAX_TEXT_BYTES = 1_048_576;
const MAX_NAME_SHOWN = 64;
const MAX_LIMIT = 10_000;
const MAX_LISTED = 1_000;
const MAX_COMMIT_WITHIN_MS = 3_600_000;
/** How often a text is read out of a text it is escaped in. */
const MAX_ESCAPED = 32;

const NOT_A_REQUEST =
  'The editor takes one JSON request such as {"query": {"collection": "products", "query": "*:*", "limit": 50}}.';

const refusal = (sentence: string) => ({ refusal: `${sentence} Nothing was sent.` });

/** A name from the text as a sentence shows it. */
const shown = (name: string): string => shownSentence(name.slice(0, MAX_NAME_SHOWN));

const isWhole = (value: unknown, least: number, most: number): value is number =>
  Number.isSafeInteger(value) && (value as number) >= least && (value as number) <= most;

const isScalar = (value: unknown): boolean => ["string", "number", "boolean"].includes(typeof value);

function parsed(text: string): unknown {
  // The text is at most 1 MiB, which bounds its values too, so only its nesting is looked at.
  if (jsonSize(text, { parts: Number.POSITIVE_INFINITY, depth: ANSWER_MAX_DEPTH }).over !== undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Every text `value` holds, whose depth the parse bounded; a member's name reads as the local parameter it becomes. */
function* textsOf(value: unknown): Generator<string> {
  if (typeof value === "string") yield value;
  if (typeof value !== "object" || value === null) return;
  for (const [name, member] of Object.entries(value)) {
    if (!Array.isArray(value)) yield `${name}=`;
    yield* textsOf(member);
  }
}

/** The local parameter that names an address, with the white space the server skips before the sign. */
const NAMES_ADDRESS = /solrUrl[\s\x1c-\x1f]*=/;
const ESCAPE = /\\(?:u([0-9a-fA-F]{4})|([^]))/g;

/**
 * Why a search is not sent for what one of its texts asks of the server. A join over `solrUrl` makes the server send a
 * request to another address. A query may stand in a text inside a query, escaped once for each, so every text is read
 * at each of these levels.
 */
function reachesElsewhere(search: JsonObject): string | undefined {
  for (const text of textsOf(search)) {
    let level = text;
    for (let depth = 0; ; depth += 1) {
      if (NAMES_ADDRESS.test(level)) {
        return "A search takes no solrUrl here: it makes the server send a request to an address of its own.";
      }
      const inner = level.replaceAll(ESCAPE, (_all, code: string | undefined, character: string) =>
        code === undefined ? character : String.fromCharCode(Number.parseInt(code, 16)),
      );
      if (inner === level) break;
      if (depth === MAX_ESCAPED) return `A text of this search is escaped more than ${MAX_ESCAPED} times over.`;
      level = inner;
    }
  }
  return undefined;
}

function refusesParams(params: unknown): string | undefined {
  if (params === undefined) return undefined;
  if (!isObject(params)) return "params is an object of parameter names and values.";
  for (const [name, value] of Object.entries(params)) {
    if (!isParameter(name)) {
      return `params takes no ${shown(name)} here. It takes the parameters of the query parsers and of highlighting, and shards.tolerant.`;
    }
    if (!(isScalar(value) || (Array.isArray(value) && value.every(isScalar)))) {
      return `params holds a text, a number, a boolean or a list of those, and ${name} is none.`;
    }
  }
  return undefined;
}

/** Why the members of a `query` are not sent, or undefined where they are. */
function refusesQuery(value: JsonObject): string | undefined {
  const { query, sort, limit, offset, facet, params } = value;
  if (Object.hasOwn(value, "query") && typeof query !== "string" && !isObject(query)) {
    return "query is a text, or an object of the JSON Query DSL.";
  }
  if (Object.hasOwn(value, "sort") && (typeof sort !== "string" || /(?:^|,)\s*$/.test(sort))) {
    return 'sort is a text such as "price asc, id asc", without a comma at its end.';
  }
  if (Object.hasOwn(value, "limit") && !isWhole(limit, 0, MAX_LIMIT)) {
    return isWhole(limit, 0, Number.MAX_SAFE_INTEGER)
      ? "limit is at most 10,000: leave it out to page through every match."
      : "limit is a whole number from 0 to 10,000.";
  }
  if (Object.hasOwn(value, "facet")) {
    if (!isObject(facet)) return "facet is an object of facet names and what each counts.";
    if (limit !== undefined && limit !== 0 ? true : offset !== undefined) {
      return "A query with facet answers the facets alone: leave limit out, and read the documents with a request of their own.";
    }
  }
  if (Object.hasOwn(value, "offset")) {
    if (limit === undefined) return "offset needs limit: without a limit the request is read from its first document.";
    if (!isWhole(offset, 0, Number.MAX_SAFE_INTEGER)) return "offset is a whole number from 0.";
  }
  return refusesParams(params) ?? reachesElsewhere(value);
}

/** `value` is the request as its numbers read, and `literal` the same with each number as it was typed. */
function readQuery(collection: string, value: JsonObject, literal: JsonObject): Reading {
  const refused = refusesQuery(value);
  if (refused !== undefined) return refusal(refused);
  const { collection: _collection, ...members } = literal;
  const facets = Object.hasOwn(value, "facet");
  const limit = facets ? 0 : (value.limit as number | undefined);
  const body = {
    query: "*:*",
    ...members,
    ...(limit === undefined ? {} : { limit }),
    ...(Object.hasOwn(value, "offset") ? { offset: value.offset } : {}),
  };
  return { operation: "query", writes: false, collection, body, limit, facets };
}

/** The parameters `commit` and `commitWithin` become, or why they are not sent. */
function commitOptions({ commit, commitWithin }: JsonObject): Readonly<Record<string, string>> | string {
  if (commit !== undefined && commitWithin !== undefined) return "Write either commit or commitWithin, not both.";
  if (commit !== undefined && typeof commit !== "boolean") return "commit is true or false.";
  if (commitWithin === undefined) return commit === true ? { commit: "true" } : {};
  return isWhole(commitWithin, 1, MAX_COMMIT_WITHIN_MS)
    ? { commitWithin: String(commitWithin) }
    : "commitWithin is a whole number of milliseconds from 1 to 3,600,000.";
}

const isListOf = (value: unknown, fits: (item: unknown) => boolean): value is readonly unknown[] =>
  Array.isArray(value) && value.length >= 1 && value.length <= MAX_LISTED && value.every(fits);

const isId = (id: unknown): boolean => typeof id === "string" || (isRawNumber(id) && /^-?\d+$/.test(id.rawJSON));

function readWrite(
  operation: WriteRequest["operation"],
  collection: string,
  literal: JsonObject,
  value: JsonObject,
): Reading {
  const options = commitOptions(value);
  if (typeof options === "string") return refusal(options);
  const write = { operation, writes: true, collection, options } as const;
  if (operation === "commit") return { ...write, body: { commit: {} } };
  if (operation === "add") {
    const { docs } = literal;
    return isListOf(docs, isObject)
      ? { ...write, body: docs, documents: docs.length }
      : refusal("docs is a list of 1 to 1,000 documents, each an object of field names and values.");
  }
  const { ids, query } = literal;
  if ((ids === undefined) === (query === undefined)) return refusal("delete takes either ids or query.");
  if (query !== undefined) {
    return typeof query === "string" && query.trim() !== ""
      ? { ...write, body: { delete: { query } }, query }
      : refusal("query is a text that says which documents to delete.");
  }
  return isListOf(ids, isId)
    ? { ...write, body: { delete: ids }, documents: ids.length }
    : refusal("ids is a list of 1 to 1,000 texts or whole numbers.");
}

export function readRequest(text: string): Reading {
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) {
    return refusal("The text is longer than 1 MiB, the most the editor sends.");
  }
  const request = parsed(text);
  if (!isObject(request)) return refusal(NOT_A_REQUEST);
  if (repeatsAKey(text)) return refusal("The JSON request names one member twice.");
  const [entry, ...others] = Object.entries(request);
  if (entry === undefined || others.length > 0) return refusal(NOT_A_REQUEST);
  const [operation, value] = entry;
  if (!isEditorOperation(operation) || !isObject(value)) return refusal(NOT_A_REQUEST);
  const { members }: { members: readonly string[] } = EDITOR_OPERATIONS[operation];
  const unknown = Object.keys(value).find((name) => !members.includes(name));
  if (unknown === "queries") {
    return refusal(
      `${operation} takes no member queries here: Solr reads its names as request parameters. Write the clause inside query or filter.`,
    );
  }
  if (unknown !== undefined) {
    return refusal(`${operation} takes no member ${shown(unknown)} here. It takes ${members.join(", ")}.`);
  }
  const { collection } = value;
  if (typeof collection !== "string") return refusal(`${operation} needs collection, the name as a text.`);
  if (!isCollectionName(collection)) return { refusal: notACollectionName(collection) };
  const literal = (parseLiteral(text) as Readonly<Record<string, JsonObject>>)[operation] as JsonObject;
  return operation === "query"
    ? readQuery(collection, value, literal)
    : readWrite(operation, collection, literal, value);
}
