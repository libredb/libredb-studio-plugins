/**
 * The facets of an answer as one table: a row for each bucket, and one for each part of a facet that is none, such as
 * `missing` or `after`. A facet inside a bucket stays a document in its cell. A facet of a shape this package does not
 * know is a row with what the server sent.
 */
import { type JsonCellText, type ResultSource, sparseRowsSource } from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import { figureOf, isObject, type JsonObject } from "./answer";
import { SolrError } from "./errors";
import { cellOf } from "./values";

const MAX_COLUMNS = 1_000;
const MAX_CELLS = 10_000_000;
const TOO_MANY = "These facets have more than 1,000 different members. Ask for fewer in one request.";
const TOO_MANY_CELLS = `This answer makes more than ${MAX_CELLS.toLocaleString("en-US")} cells. Ask for fewer facets, or for fewer buckets with limit.`;

interface Row {
  /** Absent for the count over all matches. */
  readonly facet?: string;
  readonly part?: string;
  readonly members: JsonObject;
}

/** A value as the members of a row: an object's own, and anything else as the row's one value. */
const membersOf = (value: unknown): JsonObject => (isObject(value) ? value : { value });

function rowsOf(facet: string, value: unknown): Row[] {
  if (!isObject(value) || !Array.isArray(value.buckets)) return [{ facet, members: membersOf(value) }];
  return Object.entries(value).flatMap(([part, member]): Row[] => {
    if (part === "buckets") return (member as unknown[]).map((bucket) => ({ facet, members: membersOf(bucket) }));
    return [{ facet, part, members: part === "numBuckets" ? { count: member } : membersOf(member) }];
  });
}

export function facetsSource(facets: JsonObject): ResultSource {
  const rows = Object.entries(facets).flatMap(([name, value]): Row[] =>
    // The matches the facets count, unless a facet of the request took this name.
    name === "count" && figureOf(value) !== undefined ? [{ members: { count: value } }] : rowsOf(name, value),
  );
  const names = [...new Set(rows.flatMap(({ members }) => Object.keys(members)))];
  const columns = uniqueFieldNames(["[facet]", "[part]", ...names]).map((name) => ({ name }));
  if (columns.length > MAX_COLUMNS) throw new SolrError("byte-budget-refusal", TOO_MANY);
  if (rows.length * columns.length > MAX_CELLS) throw new SolrError("byte-budget-refusal", TOO_MANY_CELLS);
  const texts: JsonCellText[] = [];
  const cells = rows.map(({ facet, part, members }, row) => [
    facet,
    part,
    ...names.map((name, at) => {
      if (!Object.hasOwn(members, name)) return undefined;
      const { value, text } = cellOf(members[name]);
      if (text !== undefined) texts.push({ row, column: at + 2, text });
      return value;
    }),
  ]);
  const source = sparseRowsSource(columns, cells, rows.length);
  return texts.length === 0 ? source : Object.freeze({ ...source, jsonTexts: texts });
}
