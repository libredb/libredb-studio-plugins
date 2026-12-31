/** An object's source: the statement that made it, as SQLite keeps it. */
import { applySourceBound, type ObjectSourceDocument, SOURCE_CHARACTER_LIMIT } from "@libredb/provider-sdk/calls";
import { ask } from "./answer";
import type { Send } from "./client";
import { RqliteError } from "./errors";
import type { Kind } from "./objects";
import { asLiteral } from "./texts";

const PART = { id: "definition", label: "Definition" } as const;
const OF_CONSTRAINT = "SQLite made this index for a constraint of its table. It has no statement of its own.";

export async function readSource(send: Send, path: readonly string[], kind: Kind): Promise<ObjectSourceDocument> {
  const [row] = await ask(
    send,
    `SELECT sql FROM sqlite_schema WHERE type = '${kind}' AND name = ${asLiteral(path.at(-1) ?? "")}`,
    "sql",
  );
  if (row === undefined) throw new RqliteError("query", `This database has no ${kind} of this name.`);
  if (typeof row.sql !== "string") return { path, kind, parts: [{ ...PART, unavailable: OF_CONSTRAINT }] };
  const { text, truncated } = applySourceBound(row.sql, SOURCE_CHARACTER_LIMIT);
  return {
    path,
    kind,
    parts: [
      {
        ...PART,
        text,
        language: "sql",
        form: "complete",
        origin: "stored",
        ...(truncated === undefined ? {} : { truncated }),
      },
    ],
  };
}
