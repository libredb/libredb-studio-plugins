/**
 * The editor's text as one read: a JSON object with one of two operations. The reading is pure and refuses whatever
 * the run would pass over or take otherwise than it was written: a member the operation does not have, a member written
 * twice, a name that would be another address. No refusal repeats a word of the text.
 */
import { repeatsAKey } from "@libredb/provider-sdk/values";
import { isObject, type JsonObject, parseExact, scan } from "./answer";
import { readTopic, type Topic } from "./names";

/** The place of a message: its ledger, its entry and, in a batch, its number there. */
export interface MessageId {
  readonly ledger: bigint;
  readonly entry: bigint;
  readonly batch: number | undefined;
}

/** Where a read of messages starts. */
export type Start =
  | { readonly at: "first" }
  | { readonly at: "last" }
  | { readonly at: "id"; readonly id: MessageId }
  /** The first message published at this time or later, in milliseconds. */
  | { readonly at: "time"; readonly ms: number };

interface OfTopic {
  readonly topic: Topic;
  readonly partition: number | undefined;
  /** The user takes that the server opens the topic, whatever its settings let go then. */
  readonly mayOpen: boolean;
}

export type MessagesRequest = OfTopic & {
  readonly operation: "messages";
  readonly from: Start;
  /** The most rows of the whole result, or undefined for as many as there are. */
  readonly limit: number | undefined;
};
export type SubscriptionsRequest = OfTopic & { readonly operation: "subscriptions" };
export type EditorRequest = MessagesRequest | SubscriptionsRequest;

const MEMBERS: Readonly<Record<EditorRequest["operation"], readonly string[]>> = Object.freeze({
  messages: ["topic", "partition", "from", "limit", "mayOpen"],
  subscriptions: ["topic", "partition", "mayOpen"],
});

const MAX_TEXT_BYTES = 1_048_576;
const MAX_PARTITION = 99_999;
const MAX_LIMIT = 10_000;
/** The end of a topic is found entry by entry, so a read from there costs two requests for each. */
const MAX_LAST = 1_000;
const DEFAULT_LAST = 50;
const MAX_ID = BigInt("9223372036854775807");
const MAX_BATCH = 2_147_483_647;

const NOT_A_REQUEST =
  'The editor takes one JSON object with one operation, such as {"messages": {"topic": "acme/shop/orders", "from": "last"}}. Nothing was sent.';
const TOO_LONG = "The request is longer than 1 MiB. Nothing was sent.";
const TWICE = "A member of the request is written twice. Nothing was sent.";
const OPERATIONS = "The operations are messages and subscriptions. Nothing was sent.";
const TOPIC = "topic is a text such as acme/shop/orders. Nothing was sent.";
const PARTITION = "partition is a whole number from 0 to 99,999. Nothing was sent.";
const LIMIT = "limit is a whole number from 1 to 10,000. Nothing was sent.";
const LIMIT_LAST = 'With "from": "last", limit is a whole number from 1 to 1,000. Nothing was sent.';
const MAY_OPEN = "mayOpen is true or false. Nothing was sent.";
const FROM = 'from is "first", "last", {"id": "49:201"} or {"time": "2026-12-01T00:00:00Z"}. Nothing was sent.';
const ID = 'id is a message\'s id as a result shows it, such as "49:201" or "49:201:12". Nothing was sent.';
const TIME =
  'time is a date and a time with a zone from 1970 on, such as "2026-12-01T00:00:00Z" or "2026-12-01T03:00:00.5+03:00". Nothing was sent.';

export interface Refusal {
  readonly refusal: string;
}

const isRefusal = (value: object): value is Refusal => Object.hasOwn(value, "refusal");

const RFC_3339 =
  /^(\d{4})-(\d{2})-(\d{2})(T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,9}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

/** The first millisecond that is not before the moment `text` writes, or undefined where it writes none. */
function momentOf(text: string): number | undefined {
  const [, year, month, day, time, fraction = "", zone] = RFC_3339.exec(text) ?? [];
  if (year === undefined) return undefined;
  const date = new Date(`${year}-${month}-${day}T00:00:00Z`);
  // A day its month does not have is another day of the next one.
  if (Number.isNaN(date.getTime()) || date.getUTCDate() !== Number(day)) return undefined;
  const nanoseconds = Number(fraction.padEnd(9, "0"));
  return Date.parse(`${year}-${month}-${day}${time}${zone}`) + Math.ceil(nanoseconds / 1_000_000);
}

const MESSAGE_ID = /^(\d{1,19}):(\d{1,19})(?::(\d{1,10}))?$/;

function idOf(text: string): MessageId | undefined {
  const [, ledger = "", entry = "", batch] = MESSAGE_ID.exec(text) ?? [];
  if (ledger === "") return undefined;
  const id = {
    ledger: BigInt(ledger),
    entry: BigInt(entry),
    batch: batch === undefined ? undefined : Number(batch),
  };
  return id.ledger > MAX_ID || id.entry > MAX_ID || (id.batch ?? 0) > MAX_BATCH ? undefined : id;
}

function startOf(value: unknown): Start | Refusal {
  if (value === undefined || value === "first") return { at: "first" };
  if (value === "last") return { at: "last" };
  if (!isObject(value) || Object.keys(value).length !== 1) return { refusal: FROM };
  if (Object.hasOwn(value, "id")) {
    const id = typeof value.id === "string" ? idOf(value.id) : undefined;
    return id === undefined ? { refusal: ID } : { at: "id", id };
  }
  if (!Object.hasOwn(value, "time")) return { refusal: FROM };
  const ms = typeof value.time === "string" ? momentOf(value.time) : undefined;
  return ms === undefined || ms < 1 ? { refusal: TIME } : { at: "time", ms };
}

const isWhole = (value: unknown, least: number, most: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= least && value <= most;

function ofTopic({ topic, partition, mayOpen = false }: JsonObject): OfTopic | Refusal {
  if (typeof topic !== "string") return { refusal: TOPIC };
  const read = readTopic(topic);
  if (isRefusal(read)) return read;
  if (partition !== undefined && !isWhole(partition, 0, MAX_PARTITION)) return { refusal: PARTITION };
  if (typeof mayOpen !== "boolean") return { refusal: MAY_OPEN };
  return { topic: read, partition, mayOpen };
}

function limitOf(limit: unknown, from: Start): { readonly limit: number | undefined } | Refusal {
  const isLast = from.at === "last";
  if (limit === undefined) return { limit: isLast ? DEFAULT_LAST : undefined };
  if (isWhole(limit, 1, isLast ? MAX_LAST : MAX_LIMIT)) return { limit };
  return { refusal: isLast ? LIMIT_LAST : LIMIT };
}

/** The members of the one operation of `text`. */
function operationOf(
  text: string,
): { readonly operation: EditorRequest["operation"]; readonly members: JsonObject } | Refusal {
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) return { refusal: TOO_LONG };
  if (scan(text).over !== undefined) return { refusal: NOT_A_REQUEST };
  let request: unknown;
  try {
    request = parseExact(text);
  } catch {
    return { refusal: NOT_A_REQUEST };
  }
  if (!isObject(request)) return { refusal: NOT_A_REQUEST };
  if (repeatsAKey(text)) return { refusal: TWICE };
  const [operation, ...more] = Object.keys(request);
  if (operation === undefined || more.length > 0) return { refusal: NOT_A_REQUEST };
  if (operation !== "messages" && operation !== "subscriptions") return { refusal: OPERATIONS };
  const members = request[operation];
  if (!isObject(members)) return { refusal: NOT_A_REQUEST };
  const takes = MEMBERS[operation];
  if (!Object.keys(members).every((name) => takes.includes(name))) {
    return { refusal: `${operation} takes ${takes.slice(0, -1).join(", ")} and ${takes.at(-1)}. Nothing was sent.` };
  }
  return { operation, members };
}

export function readRequest(text: string): EditorRequest | Refusal {
  const read = operationOf(text);
  if (isRefusal(read)) return read;
  const { operation, members } = read;
  const target = ofTopic(members);
  if (isRefusal(target)) return target;
  if (operation === "subscriptions") return { operation, ...target };
  const from = startOf(members.from);
  if (isRefusal(from)) return from;
  const limited = limitOf(members.limit, from);
  return isRefusal(limited) ? limited : { operation, ...target, from, ...limited };
}
