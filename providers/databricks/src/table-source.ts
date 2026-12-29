/**
 * An object's source from what Unity Catalog says of it. The statement that makes a table is the answer of SHOW CREATE,
 * which is a statement itself and starts the warehouse, so it is left to the user.
 */
import {
  applySourceBound,
  indentedJson,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import type { JsonObject } from "./client";
import { describeObject, type TreeScope } from "./objects";

/** Who made or changed an object, how its storage is reached, and the ids that name it to Databricks alone. */
const LEFT_OUT =
  /^(?:owner|created_by|updated_by|storage_credential_name|access_point|type_json|encryption_details|browse_only|.*_id)$/;

/** An address without what may sign it: a user before its host, and what stands behind a `?` or a `#`. */
function plainAddress(text: string): string {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(text)
    ? text.replace(/[?#][\s\S]*$/, "").replace(/^([^:]+:\/\/)[^/@]*:[^/@]*@/, "$1")
    : text;
}

/** `value` without what `LEFT_OUT` names, at any depth; an answer nests as deep as `answer.ts` lets it. */
function shown(value: unknown): unknown {
  if (typeof value === "string") return plainAddress(value);
  if (Array.isArray(value)) return value.map(shown);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([name]) => !LEFT_OUT.test(name))
      .map(([name, member]) => [name, shown(member)]),
  );
}

const textOf = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

function definitionOf(object: JsonObject, kind: string): ObjectSourcePart {
  const [id, label] = ["definition", "Definition"];
  if (kind === "table" || kind === "volume") {
    const create = kind === "table" ? " SHOW CREATE TABLE in the editor gives the statement, as a billed one." : "";
    return { id, label, unavailable: `The description is Unity Catalog's own.${create}`, statement: true };
  }
  const text = textOf(kind === "function" ? object.routine_definition : object.view_definition);
  if (text === "") {
    const unavailable =
      kind === "function"
        ? "Databricks states no definition here."
        : "Databricks states no definition here. SHOW CREATE TABLE in the editor gives one, as a billed statement.";
    return { id, label, unavailable };
  }
  // A function's body may be of another language, which the description beside it names.
  const language = kind === "function" && object.routine_body !== "SQL" ? "plaintext" : "sql";
  return { id, label, ...applySourceBound(text, SOURCE_CHARACTER_LIMIT), language, form: "partial", origin: "stored" };
}

export async function readSource(
  scope: TreeScope,
  path: readonly string[],
  kind: string,
): Promise<ObjectSourceDocument> {
  const object = await describeObject(scope, path, kind);
  // The definition has a part of its own.
  const { view_definition: _view, routine_definition: _routine, ...rest } = object;
  const description: ObjectSourcePart = {
    id: "description",
    label: "Description",
    ...applySourceBound(indentedJson(shown(rest)), SOURCE_CHARACTER_LIMIT),
    language: "json",
    form: "partial",
    origin: "rendered",
  };
  const definition = definitionOf(object, kind);
  const isDescribed = kind === "table" || kind === "volume";
  return { path, kind, parts: isDescribed ? [description, definition] : [definition, description] };
}
