/**
 * The source of a value: the streams that have it, and the fields of their lines, over the last day. No text of it
 * creates anything.
 */
import {
  applySourceBound,
  indentedJson,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import { countedOf } from "./answer";
import type { Send } from "./client";
import { byCodePoint } from "./columns";
import { isRefusal } from "./errors";
import { filterOf, TREE_HOURS, valueOf } from "./functions";
import { lastHours, lineFieldsOf } from "./objects";

const MAX_STREAMS = 200;

/** The streams of `query`: how many, and the first of them as the server writes each, with its number of lines. */
async function streamsOf(send: Send, query: string): Promise<unknown> {
  const params = { query, limit: String(MAX_STREAMS + 1), ...lastHours(TREE_HOURS) };
  const listed = countedOf((await send({ route: "streams", params })).data);
  const isCut = listed.length > MAX_STREAMS;
  const streams = listed
    .toSorted((a, b) => byCodePoint(a.value, b.value))
    .slice(0, MAX_STREAMS)
    // A list that was cut counts the lines of none.
    .map(({ value: stream, hits: lines }) => (isCut ? { stream } : { stream, lines }));
  return { streams: isCut ? `more than ${MAX_STREAMS}` : streams.length, first: streams };
}

async function fieldsOf(send: Send, query: string): Promise<unknown> {
  const fields = await lineFieldsOf(send, query);
  return fields
    .toSorted((a, b) => byCodePoint(a.value, b.value))
    .map(({ value: field, hits: lines }) => ({ field, lines }));
}

async function partOf(id: string, label: string, read: Promise<unknown>): Promise<ObjectSourcePart> {
  try {
    const { text, truncated } = applySourceBound(indentedJson(await read), SOURCE_CHARACTER_LIMIT);
    const part = { id, label, text, language: "json", form: "partial", origin: "rendered" } as const;
    return truncated === undefined ? part : { ...part, truncated };
  } catch (error) {
    if (!isRefusal(error)) throw error;
    return { id, label, unavailable: error.message };
  }
}

export async function readSource(send: Send, path: readonly string[]): Promise<ObjectSourceDocument> {
  const query = filterOf(...valueOf(path));
  const parts = await Promise.all([
    partOf("streams", "Streams", streamsOf(send, query)),
    partOf("fields", "Fields", fieldsOf(send, query)),
  ]);
  return { path, kind: "value", parts };
}
