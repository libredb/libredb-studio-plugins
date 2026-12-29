/**
 * A table's source: the server's own description of it and of its expiry, as JSON, and a word on where the columns
 * beside the keys come from. No text of it creates the table again.
 */
import {
  applySourceBound,
  indentedJson,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { isPermissionRefusal, isUnknownOperation } from "./errors";
import { describeTable, SAMPLED_ITEMS, tableOf } from "./objects";

const SAMPLED = `The columns beside the keys come from a sample of at most ${SAMPLED_ITEMS} items, so an attribute few items have may be missing. A key that may not scan the table shows its declared attributes alone.`;

function rendered(id: string, label: string, value: unknown): ObjectSourcePart {
  const { text, truncated } = applySourceBound(indentedJson(value), SOURCE_CHARACTER_LIMIT);
  const part = { id, label, text, language: "json", form: "partial", origin: "rendered" } as const;
  return truncated === undefined ? part : { ...part, truncated };
}

async function timeToLive(send: Send, name: string): Promise<ObjectSourcePart> {
  const [id, label] = ["time-to-live", "Time to live"];
  try {
    const { body } = await send({ operation: "DescribeTimeToLive", body: { TableName: name } });
    return rendered(id, label, body.TimeToLiveDescription ?? {});
  } catch (error) {
    if (!isPermissionRefusal(error) && !isUnknownOperation(error)) throw error;
    return { id, label, unavailable: error.message };
  }
}

export async function readSource(send: Send, path: readonly string[], kind: string): Promise<ObjectSourceDocument> {
  const name = tableOf(path);
  const [table, expiry] = await Promise.all([describeTable(send, name), timeToLive(send, name)]);
  return {
    path,
    kind,
    parts: [
      rendered("table", "Table", table),
      expiry,
      { id: "sampled", label: "Sampled attributes", unavailable: SAMPLED, statement: true },
    ],
  };
}
