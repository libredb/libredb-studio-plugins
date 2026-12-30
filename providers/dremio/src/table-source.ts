/** An object's source, from what Dremio's catalog says of it. SHOW CREATE states no more of a view, and less of a table. */
import {
  applySourceBound,
  indentedJson,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import { isObject, type JsonObject } from "./answer";
import { describeObject, type TreeScope } from "./objects";
import { shownNames } from "./names";

/** What a table's description leaves out: ids that name it to Dremio alone, who may do what, and its columns. */
const LEFT_OUT: ReadonlySet<string> = new Set([
  "entityType",
  "id",
  "tag",
  "owner",
  "accessControlList",
  "permissions",
  "fields",
]);

const textOf = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

const part = (text: string, language: string, origin: "stored" | "rendered"): ObjectSourcePart => ({
  id: "definition",
  label: "Definition",
  ...applySourceBound(text, SOURCE_CHARACTER_LIMIT),
  language,
  form: "partial",
  origin,
});

function tableText(table: JsonObject): string {
  const fields = Array.isArray(table.fields) ? table.fields.filter(isObject) : [];
  const namesWhere = (fact: string) => fields.filter((field) => field[fact] === true).map(({ name }) => name);
  const [partitionColumns, sortColumns] = [namesWhere("isPartitioned"), namesWhere("isSorted")];
  return indentedJson({
    ...Object.fromEntries(Object.entries(table).filter(([name]) => !LEFT_OUT.has(name))),
    ...(partitionColumns.length === 0 ? {} : { partitionColumns }),
    ...(sortColumns.length === 0 ? {} : { sortColumns }),
  });
}

function viewText({ sql, sqlContext }: JsonObject): string {
  const text = textOf(sql);
  const names = Array.isArray(sqlContext) ? sqlContext.filter((name): name is string => typeof name === "string") : [];
  return text === "" || names.length === 0 ? text : `-- Context: ${shownNames(names)}\n${text}`;
}

function functionText({ functionBody, functionArgList, returnType }: JsonObject): string {
  const body = textOf(functionBody);
  return body === "" ? "" : `-- (${textOf(functionArgList)}) RETURNS ${textOf(returnType)}\n${body}`;
}

export async function readSource(
  scope: TreeScope,
  path: readonly string[],
  kind: string,
): Promise<ObjectSourceDocument> {
  const object = await describeObject(scope, path);
  if (kind === "table") return { path, kind, parts: [part(tableText(object), "json", "rendered")] };
  const text = kind === "view" ? viewText(object) : functionText(object);
  const unavailable = `Dremio states no text for this ${kind} here.`;
  const only: ObjectSourcePart =
    text === "" ? { id: "definition", label: "Definition", unavailable } : part(text, "sql", "stored");
  return { path, kind, parts: [only] };
}
