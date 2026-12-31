import type { CatalogRegistry } from "@libredb/libredb";

/** The nullable columns of each table that has any, worked out once for all the rows of an answer. */
export type NullableColumns = ReadonlyMap<string, readonly string[]>;

/** A column's type as text. LibreDB before 0.4.0 recorded whatever it was given, so it can be anything JSON holds. */
export const typeText = (type: unknown): string => (typeof type === "string" ? type : JSON.stringify(type));

export function nullableColumns(registry: CatalogRegistry): NullableColumns {
  const nullable = new Map<string, readonly string[]>();
  for (const [name, { schema }] of registry) {
    const columns = Object.entries(schema?.columns ?? {}).filter(([, type]) => typeText(type).endsWith("?"));
    if (columns.length > 0)
      nullable.set(
        name,
        columns.map(([column]) => column),
      );
  }
  return nullable;
}

/**
 * The stored text of `key`, with null for every nullable column of its table that the row does not have: it was left
 * out, or the column is younger than the row. The table's own lens reads such a row the same way. The nulls are written
 * into the text, so what is stored beside them is shown as it is stored.
 */
export function completed(nullable: NullableColumns, key: string, text: string): string {
  const columns = nullable.get(key.slice(0, Math.max(0, key.indexOf(":"))));
  if (columns === undefined) return text;
  let row: unknown;
  try {
    row = JSON.parse(text);
  } catch {
    return text;
  }
  if (typeof row !== "object" || row === null || Array.isArray(row)) return text;
  const missing = columns
    .filter((column) => !Object.hasOwn(row, column))
    .map((column) => `${JSON.stringify(column)}:null`);
  if (missing.length === 0) return text;
  return `${text.trimEnd().slice(0, -1)}${Object.keys(row).length > 0 ? "," : ""}${missing.join(",")}}`;
}
