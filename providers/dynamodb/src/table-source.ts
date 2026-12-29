/**
 * A table's source: the server's own description of it and of its expiry, as JSON, and a word on where the columns
 * beside the keys come from. No text of it creates the table again.
 */
import {
  applySourceBound,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { isPermissionRefusal, isUnknownOperation } from "./errors";
import { describeTable, SAMPLED_ITEMS, tableOf } from "./objects";

const SAMPLED = `The columns beside the keys come from a sample of at most ${SAMPLED_ITEMS} items, so an attribute few items have may be missing. A key that may not scan the table shows its declared attributes alone.`;

/** Whether `json`, which has no space between its values, stays within the bound once it is indented by two. */
function indentedFits(json: string): boolean {
  let length = json.length;
  if (length > SOURCE_CHARACTER_LIMIT) return false;
  let depth = 0;
  // A text in quotes, two brackets with nothing between them, or one character that ends or starts a line.
  for (const [each] of json.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"|\[\]|\{\}|[[\]{},:]/g)) {
    if (each === "[" || each === "{") depth += 1;
    else if (each === "]" || each === "}") depth -= 1;
    else if (each === ":") length += 1;
    if (each.length === 1 && each !== ":") length += 1 + 2 * depth;
    if (length > SOURCE_CHARACTER_LIMIT) return false;
  }
  return true;
}

function rendered(id: string, label: string, value: unknown): ObjectSourcePart {
  const json = JSON.stringify(value);
  const { text, truncated } = applySourceBound(
    indentedFits(json) ? JSON.stringify(value, null, 2) : json,
    SOURCE_CHARACTER_LIMIT,
  );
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
