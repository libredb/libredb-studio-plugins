/** An object's source: the statement the server writes for it, without what may be a secret in it. */
import {
  applySourceBound,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import { ask } from "./answer";
import type { Send } from "./client";
import { isRefusal, notProton } from "./errors";
import { asIdentifier, objectOf } from "./names";
import type { Kind } from "./objects";
import { shownDefinition, UnreadableError } from "./secrets";

const DEFINITION = { id: "definition", label: "Definition" } as const;

export async function readSource(send: Send, path: readonly string[], kind: Kind): Promise<ObjectSourceDocument> {
  const { database, name } = objectOf(path);
  // The word is the same for every kind but a function, which no database holds.
  const object = `${asIdentifier(database)}.${asIdentifier(name)}`;
  const statement = kind === "function" ? `SHOW CREATE FUNCTION ${asIdentifier(name)}` : `SHOW CREATE STREAM ${object}`;
  const read = async (): Promise<ObjectSourcePart> => {
    const [row] = await ask(send, statement);
    const written = Object.values(row ?? {})[0];
    if (typeof written !== "string") throw notProton();
    const { text: shown, hides } = shownDefinition(written, kind);
    const { text, truncated } = applySourceBound(shown, SOURCE_CHARACTER_LIMIT);
    const form = hides ? "partial" : "complete";
    const part = { ...DEFINITION, text, language: "sql", form, origin: "regenerated" } as const;
    return truncated === undefined ? part : { ...part, truncated };
  };
  try {
    return { path, kind, parts: [await read()] };
  } catch (error) {
    if (!isRefusal(error) && !(error instanceof UnreadableError)) throw error;
    return { path, kind, parts: [{ ...DEFINITION, unavailable: error.message }] };
  }
}
