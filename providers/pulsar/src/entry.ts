/**
 * One stored entry as rows. An entry is one message, a batch of them, or a marker the server wrote for itself; what a
 * message is stands in the headers of the answer, and in a batch in front of each.
 *
 * Whatever a row lacks its `state` says, beside the notice with the number of such rows: a null alone would read as
 * "there is none".
 */
import { isObject, memberOf, parseExact, scan } from "./answer";
import { messagesOf } from "./batch";
import type { StoredEntry } from "./client";
import { count, type Tally } from "./notices";
import type { Row } from "./pages";
import { shownMoment, shownValue, VALUE_BYTES } from "./values";
import type { Search } from "./withheld";

export const MESSAGE_COLUMNS = Object.freeze([
  "id",
  "published",
  "key",
  "key_encoding",
  "value",
  "encoding",
  "size",
  "properties",
  "event_time",
  "producer",
  "sequence",
  "state",
]);
const PARTITION_COLUMN = "partition";
/** The columns of a read of one partition. */
export const PARTITION_COLUMNS = Object.freeze(["id", PARTITION_COLUMN, ...MESSAGE_COLUMNS.slice(1)]);

/** The most the SDK's transport keeps of one header. */
const HEADER_CHARACTERS = 1_024;
/** What a row takes in memory beside its texts. */
const ROW_BYTES = 512;

const PROPERTIES_LONG = "properties too long to read";
const PROPERTIES_UNREAD = "properties not readable";
const EVENT_TIME_UNREAD = "event time not readable";
const NOT_ANSWERED = "not answered by the server";
const WITHHELD = "withheld: holds the sign-in of this connection";

/** What a row is made of. */
interface Message {
  readonly id: string;
  readonly published: string | null;
  readonly key: string | undefined;
  readonly keyIsBase64: boolean;
  /** Undefined for a null value; otherwise its first bytes, or all of them. */
  readonly value: Buffer | undefined;
  readonly size: number;
  /** Undefined where they are left out, which `states` says. */
  readonly properties: Readonly<Record<string, string>> | undefined;
  readonly eventTime: string | null;
  readonly producer: string | null;
  readonly sequence: string | null;
  readonly states: readonly string[];
  /** Whether the key ends inside itself. */
  readonly keyCut: boolean;
}

export interface EntryRead {
  /** `ledger:entry`. */
  readonly id: string;
  /** The number of the partition, where the read is one of a partition. */
  readonly partition: number | undefined;
  readonly search: Search;
}

export interface EntryRows {
  readonly rows: readonly Row[];
  /** The number in the batch of the first message there was no room for, undefined where every one is there. */
  readonly next: number | undefined;
  readonly weight: number;
}

/** What may be read of an entry: how many of its messages are behind, and how much there is room for. */
export interface Room {
  readonly skip: number;
  readonly rows: number;
  readonly weight: number;
}

const rowFrom = (id: string, partition: number | undefined, cells: Row): Row =>
  partition === undefined ? [id, ...cells] : [id, partition, ...cells];

/** Whether the connection's sign-in stands anywhere in `message`. */
function holdsSignIn({ key = "", keyCut, value, properties = {}, producer }: Message, search: Search): boolean {
  if (search.longest === 0) return false;
  return (
    // A form that begins in the shown part and ends behind it would be shown in part.
    (value !== undefined && search.inBytes(value.subarray(0, VALUE_BYTES + search.longest))) ||
    search.inText(key, keyCut) ||
    search.inText(producer ?? "", true) ||
    Object.entries(properties).some(([name, text]) => search.inText(name) || search.inText(text))
  );
}

function rowOf(message: Message, { partition, search }: EntryRead, tally: Tally): { row: Row; weight: number } {
  const { id, published, key, keyIsBase64, value, size, properties, eventTime, producer, sequence, states } = message;
  if (holdsSignIn(message, search)) {
    const state = [...states, WITHHELD].join(", ");
    const cells = [published, null, null, null, null, size, null, eventTime, null, sequence, state];
    return { row: rowFrom(id, partition, cells), weight: ROW_BYTES };
  }
  const shown = value === undefined ? undefined : shownValue(value, size);
  if (shown?.cut === true) count(tally, "cut");
  const hasProperties = properties !== undefined && Object.keys(properties).length > 0;
  const cells = [
    published,
    key ?? null,
    key === undefined ? null : keyIsBase64 ? "base64" : "utf8",
    shown?.text ?? null,
    shown?.encoding ?? null,
    size,
    hasProperties ? properties : null,
    eventTime,
    producer,
    sequence,
    states.length === 0 ? null : states.join(", "),
  ];
  const texts = [key ?? "", shown?.text ?? "", ...(hasProperties ? Object.entries(properties).flat() : [])];
  const weight = texts.reduce((sum, { length }) => sum + length * 2, ROW_BYTES);
  return { row: rowFrom(id, partition, cells), weight };
}

/** The row of an entry the server had no answer for. */
export function unansweredRow({ id, partition }: Pick<EntryRead, "id" | "partition">): Row {
  return rowFrom(id, partition, [...Array.from({ length: MESSAGE_COLUMNS.length - 2 }, () => null), NOT_ANSWERED]);
}

const MOMENT = /^\d{4}-\d{2}-\d{2}T[\d:.]{5,18}(?:Z|[+-]\d{2}:\d{2})$/;
const DIGITS = /^-?\d{1,19}$/;

type Headers = StoredEntry["headers"];

function matching(headers: Headers, name: string, form: RegExp): string | null {
  const text = headers.get(name);
  return text !== undefined && form.test(text) ? text : null;
}

/** What the headers say of a message or of a whole batch beside its content. */
function statesOf(headers: Headers): readonly string[] {
  const digits = (name: string): string => matching(headers, name, DIGITS) ?? "?";
  const isTrue = (name: string): boolean => headers.get(name) === "true";
  const chunk = matching(headers, "chunk-id", DIGITS);
  return [
    ...(isTrue("is-encrypted") ? ["encrypted"] : []),
    ...(chunk === null
      ? []
      : [
          `chunk ${BigInt(chunk) + BigInt(1)} of ${digits("num-chunks-from-msg")}, ${digits("total-chunk-msg-size")} bytes in all`,
        ]),
    ...(isTrue("txn-uncommitted") ? ["transaction open"] : []),
    ...(isTrue("txn-aborted") ? ["transaction aborted"] : []),
  ];
}

/** The properties a header holds, which are JSON, or why there are none to show. */
function propertiesIn(text: string | undefined, isCut: boolean): Pick<Message, "properties"> & { state?: string } {
  if (text === undefined) return { properties: {} };
  if (isCut) return { properties: undefined, state: PROPERTIES_LONG };
  let read: unknown;
  try {
    read = scan(text).over === undefined ? parseExact(text) : undefined;
  } catch {
    read = undefined;
  }
  if (!isObject(read) || !Object.keys(read).every((name) => typeof memberOf(read, name) === "string")) {
    return { properties: undefined, state: PROPERTIES_UNREAD };
  }
  return { properties: read as Readonly<Record<string, string>> };
}

/** A message that is an entry by itself. */
function single({ headers, headersCut, body, bodyCut }: StoredEntry, id: string, tally: Tally): Message {
  const isCut = (text: string | undefined): boolean => headersCut && text?.length === HEADER_CHARACTERS;
  const [key, written] = [headers.get("partition-key"), headers.get("property")];
  const { properties, state } = propertiesIn(written, isCut(written));
  const keyCut = isCut(key);
  if (state === PROPERTIES_LONG) count(tally, "properties-cut");
  if (keyCut) count(tally, "key-cut");
  if (key?.includes(" ") === true || (properties !== undefined && written?.includes(" ") === true)) {
    count(tally, "spaces");
  }
  const whole = matching(headers, "uncompressed-size", DIGITS);
  const eventTime = matching(headers, "event-time", MOMENT);
  return {
    id,
    published: matching(headers, "publish-time", MOMENT),
    key,
    keyIsBase64: headers.get("partition-key-b64-encoded") === "true",
    keyCut,
    value: headers.get("null-value") === "true" ? undefined : body,
    size: bodyCut ? Math.max(Number(whole ?? 0), body.length + 1) : body.length,
    properties,
    eventTime,
    producer: headers.get("producer-name") ?? null,
    sequence: matching(headers, "sequence-id", DIGITS),
    states: [
      ...statesOf(headers),
      ...(keyCut ? ["key cut at 1,024 characters"] : []),
      ...(state === undefined ? [] : [state]),
      ...(eventTime === null && headers.has("event-time") ? [EVENT_TIME_UNREAD] : []),
    ],
  };
}

/** The messages of a batch behind the first `skip`. */
function* batched(entry: StoredEntry, size: number, skip: number, id: string, tally: Tally): Generator<Message> {
  const { headers, body, bodyCut } = entry;
  const published = matching(headers, "publish-time", MOMENT);
  const producer = headers.get("producer-name") ?? null;
  const shared = statesOf(headers);
  const messages = messagesOf(body, size, skip, bodyCut);
  for (;;) {
    const { value: message, done } = messages.next();
    if (done === true) {
      if (message === "broken") count(tally, "broken");
      return;
    }
    const { index, key, keyIsBase64, keyCut, properties, eventTime, payload } = message;
    if (properties === undefined) count(tally, "properties-cut");
    if (keyCut) count(tally, "key-cut");
    // 0 stands for none.
    const isUnread = eventTime !== 0 && shownMoment(eventTime) === null;
    yield {
      id: `${id}:${index}`,
      published,
      key,
      keyIsBase64,
      keyCut,
      value: payload,
      size: message.size,
      properties,
      eventTime: shownMoment(eventTime),
      producer,
      sequence: null,
      states: [
        ...shared,
        ...(keyCut ? ["key cut at 64 KiB"] : []),
        ...(properties === undefined ? [PROPERTIES_LONG] : []),
        ...(isUnread ? [EVENT_TIME_UNREAD] : []),
      ],
    };
  }
}

/** How many messages an entry is by its headers, which a HEAD of it answers too. A marker is none. */
export function sizeOf(headers: Headers): number {
  if (headers.has("marker-type")) return 0;
  const batch = matching(headers, "num-batch-message", DIGITS);
  // The parts of an encrypted batch cannot be told apart, so it is one row.
  return batch === null || headers.get("is-encrypted") === "true" ? 1 : Math.max(0, Number(batch));
}

/** The rows of `entry` behind the first `skip` of its messages, as many as there is `room` for and at least one. */
export function rowsOf(entry: StoredEntry, read: EntryRead, room: Room, tally: Tally): EntryRows {
  const { headers } = entry;
  const size = sizeOf(headers);
  if (size === 0) return { rows: [], next: undefined, weight: 0 };
  const isBatch = headers.has("num-batch-message") && headers.get("is-encrypted") !== "true";
  if (!isBatch) {
    // Where the read goes on behind the first message of an entry that is one, there is none left.
    if (room.skip > 0) return { rows: [], next: undefined, weight: 0 };
    const { row, weight } = rowOf(single(entry, read.id, tally), read, tally);
    return { rows: [row], next: undefined, weight };
  }
  const rows: Row[] = [];
  let weight = 0;
  // Counted by itself: what is behind the last row is counted when it is read again.
  const messages = batched(entry, size, room.skip, read.id, tally);
  for (let index = room.skip; ; index += 1) {
    if (rows.length >= room.rows || (rows.length > 0 && weight >= room.weight)) {
      return { rows, next: index < size ? index : undefined, weight };
    }
    const { value: message, done } = messages.next();
    if (done === true) return { rows, next: undefined, weight };
    const { row, weight: own } = rowOf(message, read, tally);
    rows.push(row);
    weight += own;
  }
}
