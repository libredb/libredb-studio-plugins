/**
 * The source of a kind: its entry of the server's description, with what the server says of it, its filters and what it
 * may lead to. The description is asked for again, since it has megabytes and a session holds its reduced form alone.
 */
import {
  applySourceBound,
  indentedJson,
  type ObjectSourceDocument,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { type Description, kindsIn } from "./description";
import { FhirError } from "./errors";
import { kindAt, RESOURCE } from "./objects";

export async function readSource(
  send: Send,
  path: readonly string[],
  description: Description,
): Promise<ObjectSourceDocument> {
  const [name] = kindAt(path, description);
  const { body } = await send({ route: "description" });
  const entry = kindsIn(body).get(name);
  if (entry === undefined) throw new FhirError("query", `The server states the kind ${name} no longer.`);
  const { text, truncated } = applySourceBound(indentedJson(entry), SOURCE_CHARACTER_LIMIT);
  const part = {
    id: "definition",
    label: "Definition",
    text,
    language: "json",
    form: "partial",
    origin: "rendered",
  } as const;
  return { path: [name], kind: RESOURCE, parts: [truncated === undefined ? part : { ...part, truncated }] };
}
