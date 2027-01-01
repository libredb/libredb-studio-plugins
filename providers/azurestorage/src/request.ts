/**
 * The editor's text as one read: a JSON object with one of three names, each with members of its own. The reading is
 * pure, and both the run and the confirmation reader stand on it.
 *
 * It refuses what a service would pass over in silence: a member it does not know, a member written twice, and a
 * `select` of everything, which the services take as no property at all.
 */
import { jsonSize, repeatsAKey } from "@libredb/provider-sdk/values";
import { isObject } from "./answer";
import { shownSentence } from "./shown";

export interface EntitiesRequest {
  readonly read: "entities";
  readonly table: string;
  readonly filter?: string;
  readonly select?: readonly string[];
  readonly limit?: number;
}

export interface BlobsRequest {
  readonly read: "blobs";
  readonly container: string;
  readonly prefix?: string;
  readonly delimiter?: string;
  readonly include?: readonly string[];
  readonly limit?: number;
}

export interface MessagesRequest {
  readonly read: "messages";
  readonly queue: string;
  readonly limit?: number;
}

export type EditorRequest = EntitiesRequest | BlobsRequest | MessagesRequest;

/** The longest text read. */
const MAX_TEXT_BYTES = 65_536;
const MAX_NAME_SHOWN = 64;
/** The most messages a queue shows at once. */
export const PEEK_MAX = 32;
const INCLUDED = ["snapshots", "versions", "deleted", "metadata", "uncommittedblobs"];
/** A property's name as a list of them can hold it: a comma would make two of it. */
const PROPERTY = /^[^\u0000-\u001f\u007f,]{1,255}$/;

const NOT_A_REQUEST =
  'Write one of {"entities": {"table": "..."}}, {"blobs": {"container": "..."}} or {"messages": {"queue": "..."}}.';

/** What a member of each form is, and how a sentence says it. */
const FORMS = {
  text: { says: "a text", holds: (value: unknown) => typeof value === "string" && value !== "" },
  texts: {
    says: "a list of texts",
    holds: (value: unknown) =>
      Array.isArray(value) && value.length > 0 && value.every((each) => typeof each === "string" && each !== ""),
  },
  count: {
    says: "a whole number from 1",
    holds: (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 1,
  },
};

type Members = Readonly<Record<string, keyof typeof FORMS>>;

/** The members of each read, the one it cannot be without first. */
const READS: Readonly<Record<EditorRequest["read"], Members>> = {
  entities: { table: "text", filter: "text", select: "texts", limit: "count" },
  blobs: { container: "text", prefix: "text", delimiter: "text", include: "texts", limit: "count" },
  messages: { queue: "text", limit: "count" },
};

const refusal = (sentence: string) => ({ refusal: `${sentence} Nothing was sent.` });
const shown = (name: string): string => shownSentence(name.slice(0, MAX_NAME_SHOWN));

/** `names` as a sentence lists them. */
const listed = (names: readonly string[]): string => `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

function parsed(text: string): unknown {
  // No request is nested deeper than its own members.
  if (jsonSize(text, { parts: MAX_TEXT_BYTES, depth: 8 }).over !== undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const isRead = (name: string): name is EditorRequest["read"] => Object.hasOwn(READS, name);

/** What a member's value is refused for beyond its form. */
function refusedValue(read: EditorRequest["read"], body: Readonly<Record<string, unknown>>): string | undefined {
  const {
    select = [],
    include = [],
    limit,
  } = body as {
    select?: readonly string[];
    include?: readonly string[];
    limit?: number;
  };
  if (read === "messages" && limit !== undefined && limit > PEEK_MAX) {
    return `A queue shows at most ${PEEK_MAX} messages at once. Set limit to ${PEEK_MAX} or less.`;
  }
  if (include.some((word) => !INCLUDED.includes(word))) return `include takes ${listed(INCLUDED)}.`;
  if (select.includes("*")) return "Leave select out to read every property.";
  if (!select.every((name) => PROPERTY.test(name))) {
    return "select holds the names of properties, each of 1 to 255 characters and without a comma.";
  }
  return undefined;
}

export function readRequest(text: string): EditorRequest | { readonly refusal: string } {
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) {
    return refusal("The text is longer than 64 KiB, the most the editor sends.");
  }
  const request = parsed(text);
  if (!isObject(request)) return refusal(NOT_A_REQUEST);
  if (repeatsAKey(text)) return refusal("The request names one member twice.");
  const [entry, ...others] = Object.entries(request);
  if (entry === undefined || others.length > 0) return refusal(NOT_A_REQUEST);
  const [read, body] = entry;
  if (!isRead(read)) {
    return refusal(`There is no read ${shown(read)}. The reads are ${listed(Object.keys(READS))}.`);
  }
  if (!isObject(body)) return refusal(NOT_A_REQUEST);
  const members = READS[read];
  const [needed = ""] = Object.keys(members);
  for (const [name, value] of Object.entries(body)) {
    const form = Object.hasOwn(members, name) ? members[name] : undefined;
    if (form === undefined) {
      return refusal(`${read} takes no ${shown(name)}. It takes ${listed(Object.keys(members))}.`);
    }
    if (!FORMS[form].holds(value)) return refusal(`${name} is ${FORMS[form].says}.`);
  }
  if (!Object.hasOwn(body, needed)) return refusal(`${read} needs ${needed}, a name as a text.`);
  const refused = refusedValue(read, body);
  // Each member was held to its form above, and none is there that the read does not have.
  return refused === undefined ? ({ ...body, read } as unknown as EditorRequest) : refusal(refused);
}
