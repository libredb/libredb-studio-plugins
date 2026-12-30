/**
 * Firestore answers into grid rows (spec 5.6): documents, aggregations, collection ids, document names and explain
 * metrics. Pure and browser-safe. Every document name and collection id an answer carries is checked against this
 * connection's database and the id rules before it is shown (spec S5), and a malformed answer is an explicit error.
 */
import { QueryError } from "./kinds";
import {
  type Column as ResultColumn,
  ROW_MAX_PARTS,
  staysText,
  staysTextWarning,
  type VectorColumnShape as VectorColumn,
} from "@libredb/provider-sdk/calls";
import type { ResultShape } from "./console/compile";
import { LIMITS } from "./constants";
import { displayFieldPath, type FieldPathSegments, isDocumentId } from "./field-path";
import { compareUtf8, type FirestoreTarget, idRefusal, isDocumentPath, relativeSegments } from "./names";
import {
  cellText,
  decodeValue,
  type FirestoreTypeName,
  isVectorValue,
  partsOf,
  type RestDocument,
  type RestValue,
  typeNameOf,
  vectorOf,
} from "./values";

export interface ShapedResult {
  readonly rows: Record<string, unknown>[];
  readonly fields: string[];
  readonly columnTypes?: Record<string, string>;
  readonly vectorColumns?: Readonly<Record<string, VectorColumn>>;
  readonly warnings: string[];
}

const MISSING_NAMES_SHOWN = 20;
/** The most columns a warning names, and how much of a name it shows. */
const COLUMNS_NAMED = 5;
const NAME_SHOWN = 60;
/** The most characters of names past the shown columns that are kept to count them. */
const UNSHOWN_NAMES_CHARS = 1_048_576;

export const RESULT_SENTENCES = {
  notList: "Firestore answered a query with something other than a list of results",
  malformed: (what: string): string => `Firestore answered ${what} in a shape Studio does not read`,
  foreignName: (name: string): string =>
    `Firestore answered with a document outside this connection's database: ${name}`,
  notDocument: (name: string): string => `Firestore answered with a name that is not a document: ${name}`,
  columnCap: (count: number): string =>
    `This result has ${count} columns; Studio shows the first 500. Add .select(...) to choose them`,
  columnCapPast: (count: number): string =>
    `This result has more than ${count} columns; Studio shows the first 500. Add .select(...) to choose them`,
  laterTypes: (names: readonly string[]): string =>
    `The column types are those of the documents read first; later documents hold another type, or a vector of another length, in ${names
      .slice(0, COLUMNS_NAMED)
      .map((name) => `"${name.length > NAME_SHOWN ? `${name.slice(0, NAME_SHOWN).toWellFormed()}...` : name}"`)
      .join(", ")}${names.length > COLUMNS_NAMED ? ` and ${names.length - COLUMNS_NAMED} more` : ""}`,
  droppedIds: (count: number): string =>
    `Firestore listed ${count} collection ids that break Firestore's id rules; Studio left them out`,
  idCap: "More collection ids exist past the 10 pages of 1,000 ids Studio reads",
  moreDocuments: "Studio lists the first 100 documents; more exist. Query the collection to page through them",
  missingDocument: (path: string): string => `No document exists at ${path}`,
  missingDocuments: (paths: readonly string[]): string =>
    `Not found: ${paths.slice(0, MISSING_NAMES_SHOWN).join(", ")}${paths.length > MISSING_NAMES_SHOWN ? `, and ${paths.length - MISSING_NAMES_SHOWN} more` : ""}`,
  aggregationCount: (count: number): string =>
    `Firestore answered an aggregation with ${count} results; Studio expects one`,
  noPlan: "Firestore answered this explain request without a query plan",
  explainReturned: (count: number): string => `The explain run returned ${count} results`,
} as const;

interface Column {
  readonly name: string;
  readonly path: FieldPathSegments;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const malformed = (what: string): QueryError => new QueryError(RESULT_SENTENCES.malformed(what));

function readDocument(value: unknown): RestDocument {
  if (!isRecord(value) || typeof value.name !== "string" || (value.fields !== undefined && !isRecord(value.fields))) {
    throw malformed("a document");
  }
  return value as unknown as RestDocument;
}

function relativeName(name: string, target: FirestoreTarget): string {
  const segments = relativeSegments(target, name);
  if (segments === null) throw new QueryError(RESULT_SENTENCES.foreignName(name));
  if (!isDocumentPath(segments)) throw new QueryError(RESULT_SENTENCES.notDocument(name));
  return segments.join("/");
}

/** The REST answer of runQuery and runAggregationQuery: an array of elements, some carrying no document. */
export function readQueryStream(json: unknown): {
  documents: RestDocument[];
  aggregates: Record<string, RestValue>[];
  explainMetrics?: unknown;
  skippedResults: number;
} {
  if (!Array.isArray(json)) throw new QueryError(RESULT_SENTENCES.notList);
  const documents: RestDocument[] = [];
  const aggregates: Record<string, RestValue>[] = [];
  let explainMetrics: unknown;
  let skippedResults = 0;
  for (const element of json) {
    if (!isRecord(element)) throw new QueryError(RESULT_SENTENCES.notList);
    if (element.document !== undefined) documents.push(readDocument(element.document));
    if (element.result !== undefined) {
      const fields = isRecord(element.result) ? (element.result.aggregateFields ?? {}) : undefined;
      if (!isRecord(fields)) throw malformed("an aggregation result");
      aggregates.push(fields as Record<string, RestValue>);
    }
    if (typeof element.skippedResults === "number") skippedResults += element.skippedResults;
    if (element.explainMetrics !== undefined) explainMetrics = element.explainMetrics;
  }
  return explainMetrics === undefined
    ? { documents, aggregates, skippedResults }
    : { documents, aggregates, explainMetrics, skippedResults };
}

function readPath(fields: RestDocument["fields"], path: FieldPathSegments): RestValue | undefined {
  let current: Readonly<Record<string, RestValue>> = fields ?? {};
  for (let index = 0; index < path.length - 1; index++) {
    const map = current[path[index]]?.mapValue;
    if (!isRecord(map)) return undefined;
    current = isRecord(map.fields) ? (map.fields as Record<string, RestValue>) : {};
  }
  return current[path[path.length - 1]];
}

function selectedColumns(select: readonly FieldPathSegments[]): Column[] {
  const columns = new Map<string, Column>();
  for (const path of select) {
    const name = displayFieldPath(path);
    if (!isDocumentId(path) && !columns.has(name)) columns.set(name, { name, path });
  }
  return [...columns.values()];
}

function unionColumns(documents: readonly RestDocument[]): Column[] {
  const names = new Set<string>();
  for (const document of documents) for (const name of Object.keys(document.fields ?? {})) names.add(name);
  return [...names].sort(compareUtf8).map((name) => ({ name, path: [name] }));
}

const typeText = (seen: ReadonlySet<FirestoreTypeName>): string => {
  const sorted = [...seen].sort(compareUtf8);
  return sorted.length === 1 ? sorted[0] : `mixed(${sorted.join("|")})`;
};

/** The documents of a result as its rows, however many reads they come in. */
export interface DocumentRows {
  /** The rows of the documents read first, under their columns. Of a whole result it says all but `warnings`. */
  first(documents: readonly RestDocument[]): Omit<ShapedResult, "warnings">;
  /** The rows of the documents that follow, a cell for each column so far, and the columns they bring. */
  later(documents: readonly RestDocument[]): {
    readonly rows: readonly (readonly unknown[])[];
    readonly newColumns: readonly ResultColumn[];
  };
  /** What there is to say of all the documents so far. */
  warnings(): string[];
}

/** What the values of one column are: their types, and the lengths of its vectors, or null once one is no vector. */
interface Seen {
  readonly types: Set<FirestoreTypeName>;
  dimensions: Set<number> | null;
}

/**
 * The columns are the fields `select` names, or else those of the documents, sorted, and those of later ones after them.
 * What a column's header says comes from the documents that brought it.
 */
export function createDocumentRows(
  select: readonly FieldPathSegments[] | undefined,
  target: FirestoreTarget,
): DocumentRows {
  const kept = new Map<string, Column>();
  const selected = select === undefined ? undefined : selectedColumns(select);
  /** The names past the shown columns, as far as they are counted. */
  const unshown = new Set<string>();
  let unshownChars = 0;
  let uncounted = false;
  /** What each column's header says, and the columns it is not true of any more. */
  const stated = new Map<string, Seen>();
  const outdated = new Set<string>();
  /** The columns in which a row shows a list or a map as text. */
  const asText = new Set<string>();

  /** Shows `column`, or counts it where there are too many. */
  const place = (column: Column): boolean => {
    if (kept.size < LIMITS.maxResultColumns - 1) {
      kept.set(column.name, column);
      return true;
    }
    if (unshownChars + column.name.length > UNSHOWN_NAMES_CHARS) uncounted = true;
    else {
      unshown.add(column.name);
      unshownChars += column.name.length;
    }
    return false;
  };
  const columnsOf = (documents: readonly RestDocument[]): Column[] =>
    unionColumns(documents).filter(({ name }) => !kept.has(name) && !unshown.has(name));

  /** Adds the type of `value` to what `seen` has of its column. */
  const note = (name: string, value: RestValue, seen: Map<string, Seen>): void => {
    const vector = isVectorValue(value) ? vectorOf(value) : null;
    const known = seen.get(name);
    if (known === undefined) {
      seen.set(name, {
        types: new Set([typeNameOf(value)]),
        dimensions: vector === null ? null : new Set([vector.length]),
      });
    } else {
      known.types.add(typeNameOf(value));
      if (vector === null) known.dimensions = null;
      else known.dimensions?.add(vector.length);
    }
  };
  const dimensionOf = (seen: Seen | undefined): number | undefined =>
    seen?.dimensions?.size === 1 ? [...seen.dimensions][0] : undefined;
  const vectorColumn = (dimension: number): VectorColumn => ({ kind: "dense", dtype: "float64", dimension });

  /** Notes the columns of which `seen` tells something else than their headers do. A null is no other type. */
  const compare = (seen: ReadonlyMap<string, Seen>): void => {
    for (const [name, { types, dimensions }] of seen) {
      const said = stated.get(name)!;
      const dimension = dimensionOf(said);
      const isOther = [...types].some((type) => type !== "null" && !said.types.has(type));
      const isLonger =
        dimension !== undefined && dimensions !== null && [...dimensions].some((length) => length !== dimension);
      if (isOther || isLonger) outdated.add(name);
    }
  };

  /**
   * The cells of `document`. Where its lists and maps have very many parts they are texts, which take a fraction of what
   * their values would.
   */
  const cellsOf = (document: RestDocument, seen: Map<string, Seen>): unknown[] => {
    const values = Array.from(kept.values(), ({ name, path }) => ({ name, value: readPath(document.fields, path) }));
    const nested = values.flatMap(({ name, value }) =>
      value?.arrayValue === undefined && value?.mapValue === undefined ? [] : [{ name, value }],
    );
    const texts = new Map<string, string>();
    if (
      partsOf(
        nested.map(({ value }) => value),
        ROW_MAX_PARTS,
      ) > ROW_MAX_PARTS
    ) {
      for (const { name, value } of nested) texts.set(name, cellText(value, target));
      if (!staysText([...texts.values()])) texts.clear();
    }
    for (const name of texts.keys()) asText.add(name);
    return values.map(({ name, value }) => {
      if (value === undefined) return undefined;
      note(name, value, seen);
      return texts.get(name) ?? decodeValue(value, target);
    });
  };

  return {
    first(documents) {
      const names = documents.map((document) => relativeName(document.name, target));
      for (const column of selected ?? columnsOf(documents)) place(column);
      const rows = documents.map((document, index) => {
        const row: Record<string, unknown> = { __name__: names[index] };
        for (const column of kept.values()) {
          const value = readPath(document.fields, column.path);
          if (value === undefined) continue;
          note(column.name, value, stated);
          row[column.name] = decodeValue(value, target);
        }
        return row;
      });
      const columnTypes: Record<string, string> = { __name__: "string" };
      const vectorColumns: Record<string, VectorColumn> = {};
      for (const name of kept.keys()) {
        const seen = stated.get(name);
        if (seen !== undefined) columnTypes[name] = typeText(seen.types);
        const dimension = dimensionOf(seen);
        if (dimension !== undefined) vectorColumns[name] = vectorColumn(dimension);
      }
      return {
        rows,
        fields: ["__name__", ...kept.keys()],
        columnTypes,
        ...(Object.keys(vectorColumns).length === 0 ? {} : { vectorColumns }),
      };
    },
    later(documents) {
      const names = documents.map((document) => relativeName(document.name, target));
      const brought = selected === undefined ? columnsOf(documents).filter(place) : [];
      const seen = new Map<string, Seen>();
      const rows = documents.map((document, index) => [names[index], ...cellsOf(document, seen)]);
      // A column's header is written as it is brought. One that `select` names was, before a document had a value for it.
      for (const { name } of brought) stated.set(name, seen.get(name)!);
      if (selected !== undefined) for (const [name, first] of seen) if (!stated.has(name)) stated.set(name, first);
      compare(seen);
      return {
        rows,
        newColumns: brought.map(({ name }) => {
          const said = stated.get(name)!;
          const dimension = dimensionOf(said);
          return {
            name,
            type: typeText(said.types),
            ...(dimension === undefined ? {} : { vector: vectorColumn(dimension) }),
          };
        }),
      };
    },
    warnings() {
      const total = 1 + kept.size + unshown.size;
      return [
        ...(uncounted ? [RESULT_SENTENCES.columnCapPast(total)] : []),
        ...(!uncounted && unshown.size > 0 ? [RESULT_SENTENCES.columnCap(total)] : []),
        ...(outdated.size > 0 ? [RESULT_SENTENCES.laterTypes([...outdated])] : []),
        ...(asText.size > 0 ? [staysTextWarning([...asText]).message] : []),
      ];
    },
  };
}

function documentRows(
  documents: readonly RestDocument[],
  select: readonly FieldPathSegments[] | undefined,
  target: FirestoreTarget,
): ShapedResult {
  const rows = createDocumentRows(select, target);
  return { ...rows.first(documents), warnings: rows.warnings() };
}

function aggregationRows(
  json: unknown,
  keys: readonly { wire: string; user: string }[],
  target: FirestoreTarget,
): ShapedResult {
  const { aggregates } = readQueryStream(json);
  if (aggregates.length !== 1) throw new QueryError(RESULT_SENTENCES.aggregationCount(aggregates.length));
  const row: Record<string, unknown> = {};
  const columnTypes: Record<string, string> = {};
  for (const key of keys) {
    const value = aggregates[0][key.wire];
    if (value === undefined) continue;
    row[key.user] = decodeValue(value, target);
    columnTypes[key.user] = typeNameOf(value);
  }
  return { rows: [row], fields: keys.map((key) => key.user), columnTypes, warnings: [] };
}

function collectionIdRows(json: unknown, parent: readonly string[]): ShapedResult {
  const listed = isRecord(json) ? (json.collectionIds ?? []) : undefined;
  if (!Array.isArray(listed) || listed.some((id) => typeof id !== "string")) throw malformed("a collection listing");
  // An id repeated across pages is listed once, as objects.ts's listCollectionIdsSorted lists it for the tree.
  const distinct = [...new Set(listed as string[])];
  const ids = distinct.filter((id) => idRefusal(id, "collection") === null).sort(compareUtf8);
  const warnings: string[] = [];
  if (ids.length < distinct.length) warnings.push(RESULT_SENTENCES.droppedIds(distinct.length - ids.length));
  if (isRecord(json) && typeof json.nextPageToken === "string" && json.nextPageToken !== "")
    warnings.push(RESULT_SENTENCES.idCap);
  return {
    rows: ids.map((id) => ({ id, path: [...parent, id].join("/") })),
    fields: ["id", "path"],
    columnTypes: { id: "string", path: "string" },
    warnings,
  };
}

function documentNameRows(json: unknown, target: FirestoreTarget): ShapedResult {
  const listed = isRecord(json) ? (json.documents ?? []) : undefined;
  if (!Array.isArray(listed)) throw malformed("a document listing");
  const rows = listed.map((element) => {
    const document = readDocument(element);
    return { __name__: relativeName(document.name, target), exists: typeof document.createTime === "string" };
  });
  const more = isRecord(json) && typeof json.nextPageToken === "string" && json.nextPageToken !== "";
  return {
    rows,
    fields: ["__name__", "exists"],
    columnTypes: { __name__: "string", exists: "boolean" },
    warnings: more ? [RESULT_SENTENCES.moreDocuments] : [],
  };
}

/** One element of a batchGet answer: the relative path it names, and its document, null where it is missing. */
export function batchGetEntry(
  element: unknown,
  target: FirestoreTarget,
): { path: string; document: RestDocument | null } {
  if (isRecord(element) && element.found !== undefined) {
    const document = readDocument(element.found);
    return { path: relativeName(document.name, target), document };
  }
  if (isRecord(element) && typeof element.missing === "string") {
    return { path: relativeName(element.missing, target), document: null };
  }
  throw malformed("a document read");
}

/** A batchGet answer as relative path to document, or to null when Firestore answered it missing. */
function readBatchGet(json: unknown, target: FirestoreTarget): Map<string, RestDocument | null> {
  if (!Array.isArray(json)) throw malformed("a document read");
  const answers = new Map<string, RestDocument | null>();
  for (const element of json) {
    const { path, document } = batchGetEntry(element, target);
    answers.set(path, document);
  }
  return answers;
}

/** What a document read says of the documents that are not there. */
export function missingWarnings(kind: "documents" | "document" | "getAll", missing: readonly string[]): string[] {
  if (missing.length === 0) return [];
  return [
    kind === "document" ? RESULT_SENTENCES.missingDocument(missing[0]!) : RESULT_SENTENCES.missingDocuments(missing),
  ];
}

function documentShape(json: unknown, target: FirestoreTarget): ShapedResult {
  const answers = [...readBatchGet(json, target)];
  if (answers.length !== 1) throw malformed("a document read");
  const [[path, document]] = answers;
  if (document !== null) return documentRows([document], undefined, target);
  return {
    rows: [],
    fields: ["__name__"],
    columnTypes: { __name__: "string" },
    warnings: missingWarnings("document", [path]),
  };
}

function getAllShape(json: unknown, order: readonly string[], target: FirestoreTarget): ShapedResult {
  const answers = readBatchGet(json, target);
  const found: RestDocument[] = [];
  const missing: string[] = [];
  for (const path of order) {
    const document = answers.get(path);
    if (document !== undefined && document !== null) found.push(document);
    else if (!missing.includes(path)) missing.push(path);
  }
  const shaped = documentRows(found, undefined, target);
  return { ...shaped, warnings: [...shaped.warnings, ...missingWarnings("getAll", missing)] };
}

function explainShape(json: unknown): ShapedResult {
  const stream = readQueryStream(json);
  if (!isRecord(stream.explainMetrics)) throw new QueryError(RESULT_SENTENCES.noPlan);
  const { planSummary, executionStats } = stream.explainMetrics;
  const indexesUsed = isRecord(planSummary) && Array.isArray(planSummary.indexesUsed) ? planSummary.indexesUsed : [];
  return {
    rows: [{ indexesUsed, executionStats: executionStats ?? null }],
    fields: ["indexesUsed", "executionStats"],
    warnings: [RESULT_SENTENCES.explainReturned(stream.documents.length + stream.aggregates.length)],
  };
}

/**
 * The elements of an answer of which only the count, the names or the plan is shown, without the fields of their
 * documents: what is kept of each until the answer has ended.
 */
export function withoutFields(elements: readonly unknown[]): unknown[] {
  return elements.map((element) =>
    isRecord(element) && element.document !== undefined
      ? { ...element, document: listedDocuments([element.document])[0] }
      : element,
  );
}

/** `withoutFields` of the documents of a listing. */
export function listedDocuments(documents: readonly unknown[]): unknown[] {
  return documents.map((document) => {
    const { name, createTime } = readDocument(document);
    return { name, createTime };
  });
}

/** One answer as grid rows, in the shape its statement compiled to. */
export function shapeResult(json: unknown, shape: ResultShape, target: FirestoreTarget): ShapedResult {
  switch (shape.kind) {
    case "documents":
      return documentRows(readQueryStream(json).documents, shape.select, target);
    case "aggregation":
      return aggregationRows(json, shape.keys, target);
    case "collectionIds":
      return collectionIdRows(json, shape.parent);
    case "documentNames":
      return documentNameRows(json, target);
    case "document":
      return documentShape(json, target);
    case "getAll":
      return getAllShape(json, shape.order, target);
    case "explain":
      return explainShape(json);
  }
}
