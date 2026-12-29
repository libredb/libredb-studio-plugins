/**
 * An object's source: what the server itself says of it, as JSON. No text of it makes the object again, and nothing in
 * it is a document of the user's but a design document.
 */
import {
  applySourceBound,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import { memberOf } from "./answer";
import type { Send } from "./client";
import { isPermissionRefusal } from "./errors";
import { findDesign, placeOf, SAMPLED_DOCUMENTS } from "./objects";

const SAMPLED = `The columns come from at most the first ${SAMPLED_DOCUMENTS} documents, so a field few documents have may be missing.`;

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

/** What a route answers of the database, or the refusal of a user who may not read it. */
async function answered(
  send: Send,
  db: string,
  [route, label]: readonly ["database" | "security" | "indexes", string],
): Promise<ObjectSourcePart> {
  try {
    return rendered(route, label, (await send({ route, db })).body);
  } catch (error) {
    if (!isPermissionRefusal(error)) throw error;
    return { id: route, label, unavailable: error.message };
  }
}

async function partsOf(send: Send, path: readonly string[], kind: string): Promise<ObjectSourceDocument["parts"]> {
  if (kind === "documents") {
    const { db } = placeOf(path);
    const answers = await Promise.all([
      answered(send, db, ["database", "Database"]),
      answered(send, db, ["security", "Access"]),
      answered(send, db, ["indexes", "Indexes"]),
    ]);
    return [...answers, { id: "sampled", label: "Sampled fields", unavailable: SAMPLED, statement: true }];
  }
  const { design, view } = await findDesign(send, path);
  if (view === undefined) return [rendered("design", "Design document", design.document)];
  const { map, reduce, options } = view.view;
  const language = memberOf(design.document, "language");
  return [rendered("view", "View", { design: design.name, name: view.name, language, map, reduce, options })];
}

export async function readSource(send: Send, path: readonly string[], kind: string): Promise<ObjectSourceDocument> {
  return { path, kind, parts: await partsOf(send, path, kind) };
}
