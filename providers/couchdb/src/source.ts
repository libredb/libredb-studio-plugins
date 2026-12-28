/**
 * An object's source: what the server itself says of it, as JSON. No text of it makes the object again, and nothing in
 * it is a document of the user's but a design document.
 */
import type { ObjectSourceDocument, ObjectSourcePart } from "@libredb/provider-sdk/calls";
import { memberOf } from "./answer";
import type { Send } from "./client";
import { isPermissionRefusal } from "./errors";
import { findDesign, placeOf, SAMPLED_DOCUMENTS } from "./objects";

const SAMPLED = `The columns come from at most the first ${SAMPLED_DOCUMENTS} documents, so a field few documents have may be missing.`;

function rendered(id: string, label: string, value: unknown): ObjectSourcePart {
  const text = JSON.stringify(value, null, 2);
  return { id, label, text, language: "json", form: "partial", origin: "rendered" };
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
