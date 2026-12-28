/**
 * The editor's text as one request: a JSON object with one operation of the closed table. The reading is pure, and both
 * the run and the confirmation reader stand on it, so what is confirmed is what is sent.
 *
 * It refuses what a server would ignore or take otherwise than it reads: a member the operation does not have, a key
 * written twice, members that rule each other out. Every other value is the server's to judge, and goes to it with the
 * digits that were typed.
 */
import { repeatsAKey } from "@libredb/provider-sdk/values";
import { isObject, type JsonObject, MAX_DEPTH, MAX_PARTS, parseExact, parseLiteral, shallow } from "./answer";
import { refusesDocument } from "./documents";
import { isOperation, type OperationName, OPERATIONS } from "./operations";
import { refusesDatabaseName, refusesPathName } from "./routes";
import { shownSentence } from "./shown";

export interface EditorRequest {
  readonly operation: OperationName;
  readonly writes: boolean;
  readonly db: string;
  readonly partition?: string;
  readonly design?: string;
  readonly view?: string;
  /** The most rows of the whole result, and the rows left out before its first one. */
  readonly limit?: number;
  readonly skip?: number;
  /** The members the server takes in the request's body as they are, each number as it was typed. */
  readonly body: JsonObject;
  /** The documents of a write. */
  readonly docs: readonly JsonObject[];
}

/** The longest text read, which the manifest states for the confirmation too. */
const MAX_TEXT_BYTES = 1_048_576;
const MAX_DOCUMENTS = 1_000;
const MAX_NAME_SHOWN = 64;

const NOT_A_REQUEST = 'The editor takes one JSON request such as {"find": {"db": "shop", "selector": {}}}.';
const BOOLEANS: ReadonlySet<string> = new Set([
  ...["allow_fallback", "conflicts", "inclusive_end", "descending", "include_docs", "reduce", "group"],
]);
/** The members that are counts, each with the least it may be. */
const COUNTS: ReadonlyMap<string, number> = new Map([
  ["limit", 1],
  ["skip", 0],
  ["group_level", 0],
]);
/** The members that name a part of the request's path. */
const PATH_NAMES = ["partition", "design", "view"] as const;

const refusal = (sentence: string) => ({ refusal: `${sentence} Nothing was sent.` });

const TOO_DEEP = `The JSON request is nested deeper than ${MAX_DEPTH} levels.`;
const TOO_MANY_PARTS = `The JSON request holds more than ${MAX_PARTS.toLocaleString("en-US")} values.`;

/** The parse of `text`, or why it is not read. */
function parsed(text: string): { readonly value: unknown } | { readonly refusal: string } {
  const readable = shallow(text);
  if (readable === undefined) return refusal(TOO_MANY_PARTS);
  if (readable.cut) return refusal(TOO_DEEP);
  try {
    return { value: JSON.parse(text) };
  } catch {
    return refusal(NOT_A_REQUEST);
  }
}

/** Why the list `keys` is not sent: of a key that stands in it twice, the server answers the rows in no fixed order. */
function refusesKeys(keys: readonly unknown[]): string | undefined {
  const seen = new Set<string>();
  for (const key of keys) {
    const written = JSON.stringify(key);
    if (seen.has(written)) {
      const shown = written.length > MAX_NAME_SHOWN ? `${written.slice(0, MAX_NAME_SHOWN)}...` : written;
      return shownSentence(`keys holds ${shown} twice.`);
    }
    seen.add(written);
  }
  return undefined;
}

/** Whether `value` holds a member of this name at any depth. */
function holdsMember(value: unknown, name: string): boolean {
  if (typeof value !== "object" || value === null) return false;
  return Object.entries(value).some(([member, held]) => member === name || holdsMember(held, name));
}

/** Why the server is not asked for `members`, or undefined where it is. */
function refusesMembers(operation: OperationName, members: JsonObject): string | undefined {
  const has = (name: string) => Object.hasOwn(members, name);
  for (const [name, value] of Object.entries(members)) {
    const least = COUNTS.get(name);
    if (least !== undefined && !(Number.isSafeInteger(value) && (value as number) >= least)) {
      return `${name} is a whole number from ${least}.`;
    }
    if (BOOLEANS.has(name) && typeof value !== "boolean") return `${name} is true or false.`;
  }
  if (has("update") && typeof members.update !== "boolean" && !(operation === "view" && members.update === "lazy")) {
    return operation === "view" ? 'update is true, false or "lazy".' : "update is true or false.";
  }
  if (has("keys")) {
    if (!Array.isArray(members.keys)) return "keys is a list.";
    if (has("key") || has("startkey") || has("endkey")) return "keys stands without key, startkey and endkey.";
  }
  if (has("key") && (has("startkey") || has("endkey"))) return "key stands without startkey and endkey.";
  for (const end of ["startkey", "endkey"]) {
    if (has(`${end}_docid`) && !has(end) && !has("key")) return `${end}_docid needs ${end}: alone it is ignored.`;
  }
  if ((operation === "find" || operation === "explain") && !isObject(members.selector)) {
    return `${operation} needs selector, a JSON object; {} is every document.`;
  }
  if (holdsMember(members.selector, "$text")) {
    return "$text needs a text index, and text search is not in this version.";
  }
  return undefined;
}

/** The documents a write sends, or why it is not sent. */
function documentsOf(
  operation: OperationName,
  members: JsonObject,
): readonly JsonObject[] | { readonly refusal: string } {
  const { id, rev, doc, docs } = members;
  if (operation === "put") {
    const refused = refusesDocument(doc, operation);
    return refused === undefined ? [doc as JsonObject] : refusal(refused);
  }
  if (operation === "delete") {
    // Without one the server answers a conflict, or makes a deleted document where none was.
    if (typeof rev !== "string" || rev === "") return refusal("delete needs rev, the document's revision as a text.");
    const deleted = { _id: id, _rev: rev, _deleted: true };
    const refused = refusesDocument(deleted, operation);
    return refused === undefined ? [deleted] : refusal(refused);
  }
  if (operation !== "bulk_docs") return [];
  if (!Array.isArray(docs) || docs.length === 0 || docs.length > MAX_DOCUMENTS) {
    return refusal(`docs is a list of 1 to ${MAX_DOCUMENTS.toLocaleString("en-US")} documents.`);
  }
  for (const [at, each] of docs.entries()) {
    const refused = refusesDocument(each, operation);
    if (refused !== undefined) return refusal(`Document ${at + 1}: ${refused}`);
  }
  return docs as readonly JsonObject[];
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
      `${shown} is not an operation of this editor. It takes ${Object.keys(OPERATIONS).join(", ")}, as in {"find": {"db": "shop", "selector": {}}}.`,
    );
  }
  if (!isObject(members)) return refusal(NOT_A_REQUEST);
  const { members: known, writes }: { members: readonly string[]; writes: boolean } = OPERATIONS[operation];
  const unknown = Object.keys(members).find((name) => name !== "db" && !known.includes(name));
  if (unknown !== undefined) {
    const shown = shownSentence(unknown.slice(0, MAX_NAME_SHOWN));
    return refusal(`${operation} takes no member ${shown}. It takes db, ${known.join(", ")}.`);
  }
  const { db, id, limit, skip } = members;
  if (typeof db !== "string") return refusal(`${operation} needs db, the database's name as a text.`);
  const closed = refusesDatabaseName(db);
  if (closed !== undefined) return { refusal: closed };
  const refused = refusesMembers(operation, members);
  if (refused !== undefined) return refusal(refused);
  const names: Partial<Record<(typeof PATH_NAMES)[number], string>> = {};
  for (const what of PATH_NAMES) {
    if (!Object.hasOwn(members, what) && (operation !== "view" || what === "partition")) continue;
    const name = members[what];
    if (typeof name !== "string") return refusal(`${operation} needs ${what}, its name as a text.`);
    const outside = refusesPathName(what, name);
    if (outside !== undefined) return { refusal: outside };
    names[what] = name;
  }
  if (operation === "get") {
    if (typeof id !== "string" || id === "") return refusal("get needs id, the document's id as a text.");
    if (Object.hasOwn(members, "rev") && typeof members.rev !== "string") return refusal("rev is a text.");
  }
  if (Array.isArray(members.keys)) {
    // Each number as its value, and one that a double would change as it was typed.
    const { keys } = (parseExact(text) as Readonly<Record<string, JsonObject>>)[operation] as JsonObject;
    const repeated = refusesKeys(keys as readonly unknown[]);
    if (repeated !== undefined) return refusal(repeated);
  }
  // The same text again, whose numbers are written as they were typed.
  const typed = (parseLiteral(text) as Readonly<Record<string, JsonObject>>)[operation] as JsonObject;
  const docs = documentsOf(operation, typed);
  if ("refusal" in docs) return docs;
  const { db: _db, limit: _limit, skip: _skip, partition: _partition, design: _design, view: _view, ...body } = typed;
  return {
    operation,
    writes,
    db,
    ...names,
    ...(typeof limit === "number" ? { limit } : {}),
    ...(typeof skip === "number" ? { skip } : {}),
    body,
    docs,
  };
}
