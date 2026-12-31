/**
 * The source of a value: the streams that have it, and what the server detected in a sample of their lines. No text of
 * it creates anything.
 */
import {
  applySourceBound,
  indentedJson,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import { objectsOf } from "./answer";
import type { Send } from "./client";
import { isRefusal } from "./errors";
import { matcherOf, TREE_HOURS, valueOf } from "./functions";
import { detectedFields, lastHours } from "./objects";

const MAX_STREAMS = 200;

/** The streams of `query`: how many, and the first of them, the order and each one's labels by name. */
async function streamsOf(send: Send, query: string): Promise<unknown> {
  const { data } = await send({ route: "series", params: { "match[]": query, ...lastHours(TREE_HOURS) } });
  const streams = objectsOf(data).map((labels) => {
    const sorted = Object.fromEntries(Object.entries(labels).sort(([a], [b]) => (a < b ? -1 : 1)));
    return { sorted, text: JSON.stringify(sorted) };
  });
  const first = streams.sort((a, b) => (a.text < b.text ? -1 : 1)).slice(0, MAX_STREAMS);
  return { streams: streams.length, first: first.map(({ sorted }) => sorted) };
}

async function fieldsOf(send: Send, query: string): Promise<unknown> {
  const fields = await detectedFields(send, query);
  return fields.map(({ label, type, cardinality, parsers }) => ({ label, type, cardinality, parsers }));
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
  const query = matcherOf(...valueOf(path));
  const parts = await Promise.all([
    partOf("streams", "Streams", streamsOf(send, query)),
    partOf("fields", "Detected fields", fieldsOf(send, query)),
  ]);
  return { path, kind: "value", parts };
}
