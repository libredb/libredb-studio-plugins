/** What stands behind an object: a table's metadata and its schema, or the SQL of a view in each dialect it has. */
import {
  applySourceBound,
  indentedJson,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import { type Table, tableIn, type View, viewIn } from "./answers";
import type { Send } from "./client";
import { currentIdOf, refNamesOf } from "./history";
import { currentVersionOf, kindOf, namedBy } from "./objects";
import { currentSchemaOf, typeText } from "./types";
import { digitsOf } from "./values";

type Parts = ObjectSourceDocument["parts"];

const jsonPart = (id: string, label: string, value: unknown): ObjectSourcePart => ({
  id,
  label,
  ...applySourceBound(indentedJson(value), SOURCE_CHARACTER_LIMIT),
  language: "json",
  form: "partial",
  origin: "rendered",
});

/** A table's metadata without its log, and of its snapshots those a branch or a tag is on and the current one. */
function metadataPart({
  metadata: { "snapshot-log": _log, snapshots, ...metadata },
  ...table
}: Table): ObjectSourcePart {
  const named = refNamesOf(metadata);
  const current = currentIdOf(metadata);
  const kept = snapshots?.filter(({ "snapshot-id": id }) => named.has(digitsOf(id)) || digitsOf(id) === current);
  return jsonPart("metadata", "Metadata", {
    ...table,
    metadata: { ...metadata, ...(kept === undefined ? {} : { snapshots: kept }) },
  });
}

function schemaPart({ metadata }: Table): ObjectSourcePart {
  const part = { id: "schema", label: "Schema" };
  const fields = currentSchemaOf(metadata)?.fields ?? [];
  if (fields.length === 0) return { ...part, unavailable: "This table has no column.", statement: true };
  const lines = fields.map(({ name, type, required, doc }) =>
    [
      `${name}: ${typeText(type)}`,
      ...(required === true ? ["required"] : []),
      ...(doc === undefined ? [] : [doc]),
    ].join(", "),
  );
  const bounded = applySourceBound(lines.join("\n"), SOURCE_CHARACTER_LIMIT);
  return { ...part, ...bounded, language: "text", form: "partial", origin: "rendered" };
}

function partsOfView(view: View): Parts {
  const representations = currentVersionOf(view.metadata)?.representations ?? [];
  const texts = representations.filter(({ type, sql }) => type === "sql" && sql !== undefined && sql.trim() !== "");
  const parts = texts.map(({ sql = "", dialect = "" }, at): ObjectSourcePart => ({
    id: `sql-${at + 1}`,
    label: dialect.trim() === "" ? "SQL" : `SQL (${dialect.slice(0, 100)})`,
    ...applySourceBound(sql, SOURCE_CHARACTER_LIMIT),
    language: "sql",
    form: "partial",
    origin: "stored",
  }));
  const none: ObjectSourcePart = { id: "sql", label: "SQL", unavailable: "This view has no SQL, only another form." };
  const [first = none, ...others] = parts;
  return [first, ...others, jsonPart("metadata", "Metadata", view)];
}

export async function readSource(send: Send, path: readonly string[], wanted: string): Promise<ObjectSourceDocument> {
  const kind = kindOf(wanted);
  const { namespace, name } = namedBy(path);
  if (kind === "view")
    return { path, kind, parts: partsOfView(viewIn((await send({ name: "view", namespace, view: name })).body)) };
  const table = tableIn((await send({ name: "table", namespace, table: name, snapshots: "refs" })).body);
  return { path, kind, parts: [metadataPart(table), schemaPart(table)] };
}
