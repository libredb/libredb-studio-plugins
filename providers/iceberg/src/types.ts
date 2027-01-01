/** Types, partitioning and sort orders as text: types as Iceberg writes them, the rest as Spark's SQL does. */
import type { Field, FieldType, PartitionField, Schema, SortOrder, TableMetadata } from "./answers";
import { CELL_CHARACTERS, digitsOf } from "./values";

/** The most characters of one type. A struct may hold thousands of fields, and stands in the row of each that holds it. */
const MAX_TYPE = 16_384;

export function typeText(type: FieldType): string {
  const pieces: string[] = [];
  let left = MAX_TYPE;
  const write = (piece: string): void => {
    if (left > 0) pieces.push(piece.slice(0, left));
    left -= piece.length;
  };
  const visit = (each: FieldType): void => {
    if (typeof each === "string") return write(each);
    write(`${each.type}<`);
    if (each.type === "list") visit(each.element);
    else if (each.type === "map") {
      visit(each.key);
      write(", ");
      visit(each.value);
    } else {
      for (const [at, { name, type: inner }] of each.fields.entries()) {
        if (left <= 0) return;
        write(`${at === 0 ? "" : ", "}${name}: `);
        visit(inner);
      }
    }
    write(">");
  };
  visit(type);
  return left < 0 ? `${pieces.join("")}...` : pieces.join("");
}

/** A field of a schema, and the one it stands in. */
export interface NestedField extends Field {
  readonly around?: NestedField;
}

/** The name of a field with the names of those around it in front, no longer than a cell shows. */
export function pathOf(field: NestedField): string {
  const names: string[] = [];
  for (let each: NestedField | undefined = field; each !== undefined; each = each.around) names.push(each.name);
  let path = "";
  for (const name of names.reverse()) {
    if (path.length > CELL_CHARACTERS) break;
    path += `${path === "" ? "" : "."}${name.slice(0, CELL_CHARACTERS + 1)}`;
  }
  return path;
}

/** The fields inside one of `type`, each by the name the format gives it. */
function inside(type: FieldType): readonly Field[] {
  if (typeof type === "string") return [];
  const made = (name: string, of: FieldType, id: Field["id"], required: boolean | undefined): Field => ({
    name,
    type: of,
    ...(id === undefined ? {} : { id }),
    ...(required === undefined ? {} : { required }),
  });
  switch (type.type) {
    case "struct":
      return type.fields;
    case "list":
      return [made("element", type.element, type["element-id"], type["element-required"])];
    case "map":
      // A key is never null, which the format says and does not write.
      return [
        made("key", type.key, type["key-id"], true),
        made("value", type.value, type["value-id"], type["value-required"]),
      ];
  }
}

/** Every field of a schema, each before those inside it. */
export function fieldsOf({ fields }: Schema): readonly NestedField[] {
  const found: NestedField[] = [];
  const visit = (each: NestedField): void => {
    found.push(each);
    for (const inner of inside(each.type)) visit({ ...inner, around: each });
  };
  for (const each of fields) visit(each);
  return found;
}

/** The schemas of a table. One of format 1 may have a single one. */
export const schemasOf = ({ schemas, schema }: Pick<TableMetadata, "schemas" | "schema">): readonly Schema[] =>
  schemas ?? (schema === undefined ? [] : [schema]);

/** The one of `schemas` whose number is `id`, or undefined. */
export const schemaOf = (schemas: readonly Schema[], id: Schema["schema-id"]): Schema | undefined =>
  id === undefined
    ? undefined
    : schemas.find(({ "schema-id": own }) => own !== undefined && digitsOf(own) === digitsOf(id));

/** The current schema of a table, which is the one it has where it names none. */
export function currentSchemaOf(metadata: TableMetadata): Schema | undefined {
  const schemas = schemasOf(metadata);
  return schemaOf(schemas, metadata["current-schema-id"]) ?? (schemas.length === 1 ? schemas[0] : undefined);
}

export type NameOf = (id: Field["id"]) => string;

/**
 * The name of a field by its number: of the current schema, or of the newest one that has it, since a table may be
 * partitioned by a column that was dropped.
 */
export function sourceNames(metadata: TableMetadata): NameOf {
  const current = currentSchemaOf(metadata);
  const newest = schemasOf(metadata).toSorted(
    (a, b) => Number(digitsOf(b["schema-id"] ?? 0)) - Number(digitsOf(a["schema-id"] ?? 0)),
  );
  const fields = new Map<string, NestedField>();
  for (const schema of current === undefined ? newest : [current, ...newest]) {
    for (const field of fieldsOf(schema)) {
      const id = field.id === undefined ? undefined : digitsOf(field.id);
      if (id !== undefined && !fields.has(id)) fields.set(id, field);
    }
  }
  return (id) => {
    if (id === undefined) return "field ?";
    const field = fields.get(digitsOf(id));
    return field === undefined ? `field ${digitsOf(id)}` : pathOf(field);
  };
}

/** `items` as one text, which ends where it is longer than a cell: each of thousands may name one long column. */
function listText<T>(items: readonly T[], textOf: (item: T) => string): string {
  let text = "";
  for (const [at, item] of items.entries()) {
    if (text.length > CELL_CHARACTERS) break;
    text += `${at === 0 ? "" : ", "}${textOf(item)}`;
  }
  return text;
}

/** The names of the columns a field of a partition or of a sort order is made of. */
export const sourceOf = (field: Pick<PartitionField, "source-id" | "source-ids">, nameOf: NameOf): string =>
  listText(field["source-ids"] ?? [field["source-id"]], nameOf);

const PERIODS: ReadonlySet<string> = new Set(["year", "month", "day", "hour"]);

function transformed(transform: string, source: string): string {
  if (transform === "identity") return source;
  if (PERIODS.has(transform)) return `${transform}s(${source})`;
  const [, name, width] = /^(bucket|truncate)\[(\d+)\]$/.exec(transform) ?? [];
  return name === undefined ? `${transform}(${source})` : `${name}(${width}, ${source})`;
}

/** The fields of one partitioning. A table of format 1 may have a single one. */
export function currentPartitioning(metadata: TableMetadata): readonly PartitionField[] | undefined {
  const { "partition-specs": specs, "default-spec-id": id } = metadata;
  if (specs === undefined) return metadata["partition-spec"];
  const isCurrent = ({ "spec-id": own }: (typeof specs)[number]): boolean =>
    own !== undefined && id !== undefined && digitsOf(own) === digitsOf(id);
  return (specs.find(isCurrent) ?? (specs.length === 1 ? specs[0] : undefined))?.fields;
}

/** `days(placed), bucket(16, id)`, empty for a table that is not partitioned. A field that was taken out is `void`. */
export const partitioningText = (fields: readonly PartitionField[], nameOf: NameOf): string =>
  listText(
    fields.filter(({ transform }) => transform !== "void"),
    (field) => transformed(field.transform, sourceOf(field, nameOf)),
  );

/** `days(placed) desc nulls-last`, empty for a table without an order. */
export const sortText = ({ fields }: SortOrder, nameOf: NameOf): string =>
  listText(fields, (field) =>
    [transformed(field.transform, sourceOf(field, nameOf)), field.direction, field["null-order"]]
      .filter((word) => word !== undefined)
      .join(" "),
  );
