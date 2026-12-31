/** A table's source: the statement the server writes for it, with the settings that are not at their default. */
import { applySourceBound, type ObjectSourceDocument, SOURCE_CHARACTER_LIMIT } from "@libredb/provider-sdk/calls";
import { asked, textOf } from "./asked";
import type { Send } from "./client";
import { ManticoreError, notManticore } from "./errors";
import { nameOf } from "./names";
import type { Kind } from "./objects";

/** What the server's second process makes of the refusal, which says nothing about the table. */
const UNREAD = /^You have an error in your query\b/;

export async function readSource(send: Send, path: readonly string[], kind: Kind): Promise<ObjectSourceDocument> {
  const name = nameOf(path);
  const read = async (): Promise<string> => {
    try {
      const { rows } = await asked(send, `SHOW CREATE TABLE ${name}`, ["Table", "Create Table"]);
      const text = textOf(rows[0]?.[1]);
      if (text === undefined || rows.length !== 1) throw notManticore();
      return text;
    } catch (error) {
      if (!(error instanceof ManticoreError) || error.kind !== "query" || !UNREAD.test(error.message)) throw error;
      throw new ManticoreError("query", `There is no table ${path[0]}.`, error.facts);
    }
  };
  const { text, truncated } = applySourceBound(await read(), SOURCE_CHARACTER_LIMIT);
  return {
    path,
    kind,
    parts: [
      {
        id: "definition",
        label: "Definition",
        text,
        language: "sql",
        form: "complete",
        origin: "regenerated",
        ...(truncated === undefined ? {} : { truncated }),
      },
    ],
  };
}
