/** A table's source: what the server says of it, since Harper's SQL has no statement that makes one. */
import {
  applySourceBound,
  indentedJson,
  type ObjectSourceDocument,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { describedTable } from "./objects";

export async function readSource(send: Send, path: readonly string[], kind: string): Promise<ObjectSourceDocument> {
  const table = await describedTable(send, path);
  return {
    path,
    kind,
    parts: [
      {
        id: "description",
        label: "Description",
        ...applySourceBound(indentedJson(table), SOURCE_CHARACTER_LIMIT),
        language: "json",
        form: "partial",
        origin: "rendered",
      },
    ],
  };
}
