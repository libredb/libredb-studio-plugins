/**
 * What the package takes of a catalog's answers, by name, and nothing else. This module alone sees the body of a table,
 * a view or a namespace. It builds new objects of the members it names, so that a member it does not name is in no
 * answer of the package: a catalog may send storage credentials beside a table's metadata, and the protocol may gain
 * such a member later.
 *
 * What is read keeps the names of the protocol, since a table's metadata is shown as such.
 */
import { compactRecord, isRawNumber, type RawNumber } from "@libredb/provider-sdk/values";
import { plainLocation, propertyShown, type PropertiesOf } from "./allowed";
import { isObject, type JsonObject, memberOf } from "./answer";
import { IcebergError, notIceberg } from "./errors";

/** A number of an answer, as its digits where a double would change it. */
export type Figure = number | RawNumber;

/** A type of Iceberg: a word such as `long` or `decimal(10, 2)`, or one made of others. */
export type FieldType =
  | string
  | { readonly type: "struct"; readonly fields: readonly Field[] }
  | {
      readonly type: "list";
      readonly "element-id"?: Figure;
      readonly element: FieldType;
      readonly "element-required"?: boolean;
    }
  | {
      readonly type: "map";
      readonly "key-id"?: Figure;
      readonly key: FieldType;
      readonly "value-id"?: Figure;
      readonly value: FieldType;
      readonly "value-required"?: boolean;
    };

export interface Field {
  readonly id?: Figure;
  readonly name: string;
  readonly type: FieldType;
  readonly required?: boolean;
  readonly doc?: string;
  readonly "initial-default"?: unknown;
  readonly "write-default"?: unknown;
}

export interface Schema {
  readonly "schema-id"?: Figure;
  readonly "identifier-field-ids"?: readonly Figure[];
  readonly fields: readonly Field[];
}

interface Derived {
  readonly "source-id"?: Figure;
  readonly "source-ids"?: readonly Figure[];
  readonly transform: string;
}

export interface PartitionField extends Derived {
  readonly "field-id"?: Figure;
  readonly name?: string;
}

export interface PartitionSpec {
  readonly "spec-id"?: Figure;
  readonly fields: readonly PartitionField[];
}

export interface SortField extends Derived {
  readonly direction?: string;
  readonly "null-order"?: string;
}

export interface SortOrder {
  readonly "order-id"?: Figure;
  readonly fields: readonly SortField[];
}

/** The properties that may be shown by their names, each that may not as `WITHHELD`. */
export type Properties = Readonly<Record<string, string>>;

export interface Snapshot {
  readonly "snapshot-id": Figure;
  readonly "parent-snapshot-id"?: Figure;
  readonly "sequence-number"?: Figure;
  readonly "timestamp-ms"?: Figure;
  readonly "manifest-list"?: string;
  readonly "schema-id"?: Figure;
  readonly summary?: Properties;
  readonly "first-row-id"?: Figure;
  readonly "added-rows"?: Figure;
}

export interface LogEntry {
  readonly "snapshot-id": Figure;
  readonly "timestamp-ms"?: Figure;
}

export interface Ref {
  readonly "snapshot-id": Figure;
  readonly type?: string;
  readonly "max-ref-age-ms"?: Figure;
  readonly "max-snapshot-age-ms"?: Figure;
  readonly "min-snapshots-to-keep"?: Figure;
}

export interface TableMetadata {
  readonly "format-version"?: Figure;
  readonly "table-uuid"?: string;
  readonly location?: string;
  readonly "last-sequence-number"?: Figure;
  readonly "last-column-id"?: Figure;
  readonly "next-row-id"?: Figure;
  readonly "current-schema-id"?: Figure;
  readonly schemas?: readonly Schema[];
  readonly schema?: Schema;
  readonly "default-spec-id"?: Figure;
  readonly "partition-specs"?: readonly PartitionSpec[];
  readonly "partition-spec"?: readonly PartitionField[];
  readonly "last-partition-id"?: Figure;
  readonly "default-sort-order-id"?: Figure;
  readonly "sort-orders"?: readonly SortOrder[];
  readonly properties?: Properties;
  readonly "current-snapshot-id"?: Figure;
  readonly refs?: Readonly<Record<string, Ref>>;
  readonly snapshots?: readonly Snapshot[];
  readonly "snapshot-log"?: readonly LogEntry[];
}

export interface Table {
  readonly "metadata-location"?: string;
  readonly metadata: TableMetadata;
}

export interface Representation {
  readonly type?: string;
  readonly dialect?: string;
  readonly sql?: string;
}

export interface ViewVersion {
  readonly "version-id"?: Figure;
  readonly "timestamp-ms"?: Figure;
  readonly "schema-id"?: Figure;
  readonly "default-catalog"?: string;
  readonly "default-namespace"?: readonly string[];
  readonly summary?: Properties;
  readonly representations?: readonly Representation[];
}

export interface ViewMetadata {
  readonly "view-uuid"?: string;
  readonly "format-version"?: Figure;
  readonly location?: string;
  readonly "current-version-id"?: Figure;
  readonly versions?: readonly ViewVersion[];
  readonly "version-log"?: readonly { readonly "version-id"?: Figure; readonly "timestamp-ms"?: Figure }[];
  readonly schemas?: readonly Schema[];
  readonly properties?: Properties;
}

export interface View {
  readonly "metadata-location"?: string;
  readonly metadata: ViewMetadata;
}

/** Reads one member, and throws where it is of another form. */
type Reader = (value: unknown) => unknown;

const isGiven = (value: unknown): boolean => value !== undefined && value !== null;

const text: Reader = (value) => {
  if (typeof value !== "string") throw notIceberg();
  return value;
};

const flag: Reader = (value) => {
  if (typeof value !== "boolean") throw notIceberg();
  return value;
};

const figure: Reader = (value) => {
  if (typeof value !== "number" && !isRawNumber(value)) throw notIceberg();
  return value;
};

const location: Reader = (value) => plainLocation(text(value) as string);

/** A default of a column, which is a value of the table's own and may be of any form. */
const anything: Reader = (value) => value;

const list =
  (of: Reader): Reader =>
  (value) => {
    if (!Array.isArray(value)) throw notIceberg();
    return value.map(of);
  };

/** The most properties, branches or fields of a partitioning of one thing. */
const MAX_ENTRIES = 50_000;

const TOO_MANY_ENTRIES =
  "The answer has more than 50,000 properties, branches or partition fields in one place, the most this package reads.";

const tooManyEntries = (): IcebergError => new IcebergError("byte-budget-refusal", TOO_MANY_ENTRIES);

/** A list that is short in any table, and is refused where it is not. */
const shortList =
  (of: Reader): Reader =>
  (value) => {
    if (Array.isArray(value) && value.length > MAX_ENTRIES) throw tooManyEntries();
    return list(of)(value);
  };

/** The named members of an object, in the order they stand here. Each of `needed` has to be there. */
const members = (readers: Readonly<Record<string, Reader>>, needed: readonly string[] = []): Reader => {
  const named = Object.entries(readers);
  return (value) => {
    if (!isObject(value)) throw notIceberg();
    const read: Record<string, unknown> = {};
    for (const [name, reader] of named) {
      const member = memberOf(value, name);
      if (isGiven(member)) read[name] = reader(member);
      else if (needed.includes(name)) throw notIceberg();
    }
    return read;
  };
};

/** The entries of an object whose names are not the package's to know. */
function entriesOf(value: unknown): [name: string, value: unknown][] {
  if (!isObject(value)) throw notIceberg();
  if (Object.keys(value).length > MAX_ENTRIES) throw tooManyEntries();
  return Object.entries(value);
}

const byName =
  (of: Reader): Reader =>
  (value) =>
    compactRecord(entriesOf(value).map(([name, member]) => [name, of(member)] as const));

const MAX_PROPERTY_NAME = 255;

const properties =
  (of: PropertiesOf): Reader =>
  (value) =>
    compactRecord(
      entriesOf(value).map(([name, member], at) => [
        // No two names are cut to the same one.
        name.length > MAX_PROPERTY_NAME ? `${name.slice(0, MAX_PROPERTY_NAME)}... (property ${at + 1})` : name,
        propertyShown(of, name, typeof member === "string" ? member : JSON.stringify(member)),
      ]),
    );

const fieldType: Reader = (value) => {
  if (typeof value === "string") return value;
  switch (memberOf(value, "type")) {
    case "struct":
      return struct(value);
    case "list":
      return listType(value);
    case "map":
      return mapType(value);
    default:
      throw notIceberg();
  }
};

const field = members(
  {
    id: figure,
    name: text,
    type: fieldType,
    required: flag,
    doc: text,
    "initial-default": anything,
    "write-default": anything,
  },
  ["name", "type"],
);
const struct = members({ type: text, fields: list(field) }, ["fields"]);
const listType = members({ type: text, "element-id": figure, element: fieldType, "element-required": flag }, [
  "element",
]);
const mapType = members(
  { type: text, "key-id": figure, key: fieldType, "value-id": figure, value: fieldType, "value-required": flag },
  ["key", "value"],
);

const schema = members({ "schema-id": figure, "identifier-field-ids": list(figure), fields: list(field) }, ["fields"]);

const DERIVED = { "source-id": figure, "source-ids": list(figure), transform: text };
const partitionField = members({ ...DERIVED, "field-id": figure, name: text }, ["transform"]);
const partitionSpec = members({ "spec-id": figure, fields: shortList(partitionField) }, ["fields"]);
const sortField = members({ ...DERIVED, direction: text, "null-order": text }, ["transform"]);
const sortOrder = members({ "order-id": figure, fields: shortList(sortField) }, ["fields"]);

const snapshot = members(
  {
    "snapshot-id": figure,
    "parent-snapshot-id": figure,
    "sequence-number": figure,
    "timestamp-ms": figure,
    "manifest-list": location,
    "schema-id": figure,
    summary: properties("summary"),
    "first-row-id": figure,
    "added-rows": figure,
  },
  ["snapshot-id"],
);
const logEntry = members({ "snapshot-id": figure, "timestamp-ms": figure }, ["snapshot-id"]);
const ref = members(
  {
    "snapshot-id": figure,
    type: text,
    "max-ref-age-ms": figure,
    "max-snapshot-age-ms": figure,
    "min-snapshots-to-keep": figure,
  },
  ["snapshot-id"],
);

const table = members(
  {
    "metadata-location": location,
    metadata: members({
      "format-version": figure,
      "table-uuid": text,
      location,
      "last-sequence-number": figure,
      "last-column-id": figure,
      "next-row-id": figure,
      "current-schema-id": figure,
      schemas: list(schema),
      schema,
      "default-spec-id": figure,
      "partition-specs": list(partitionSpec),
      "partition-spec": shortList(partitionField),
      "last-partition-id": figure,
      "default-sort-order-id": figure,
      "sort-orders": list(sortOrder),
      properties: properties("table"),
      "current-snapshot-id": figure,
      refs: byName(ref),
      snapshots: list(snapshot),
      "snapshot-log": list(logEntry),
    }),
  },
  ["metadata"],
);

const representation = members({ type: text, dialect: text, sql: text });
const viewVersion = members({
  "version-id": figure,
  "timestamp-ms": figure,
  "schema-id": figure,
  "default-catalog": text,
  "default-namespace": list(text),
  summary: properties("summary"),
  representations: list(representation),
});

const view = members(
  {
    "metadata-location": location,
    metadata: members({
      "view-uuid": text,
      "format-version": figure,
      location,
      "current-version-id": figure,
      versions: list(viewVersion),
      "version-log": list(members({ "version-id": figure, "timestamp-ms": figure })),
      schemas: list(schema),
      properties: properties("view"),
    }),
  },
  ["metadata"],
);

const namespace = members({ properties: properties("namespace") });

export const tableIn = (body: unknown): Table => table(body) as Table;
export const viewIn = (body: unknown): View => view(body) as View;

/** The properties of a namespace, or undefined where the catalog states none, as one that does not keep them does. */
export const namespaceIn = (body: unknown): Properties | undefined =>
  (namespace(body) as { readonly properties?: Properties }).properties;

/** A page of a list, and the token of the next one. */
export interface NamesPage {
  /** Each name of the page: of a namespace with all of its parts, of a table or a view alone. */
  readonly names: readonly (readonly string[])[];
  readonly next: string | undefined;
}

const nameParts = list(text);

function nextOf(body: JsonObject): string | undefined {
  const next = memberOf(body, "next-page-token");
  return isGiven(next) && next !== "" ? (text(next) as string) : undefined;
}

export function namespacesIn(body: unknown): NamesPage {
  if (!isObject(body)) throw notIceberg();
  const names = list(nameParts)(memberOf(body, "namespaces")) as readonly (readonly string[])[];
  return { names, next: nextOf(body) };
}

export function identifiersIn(body: unknown): NamesPage {
  if (!isObject(body)) throw notIceberg();
  const names = list((each) => [text(memberOf(each, "name"))])(memberOf(body, "identifiers"));
  return { names: names as readonly (readonly string[])[], next: nextOf(body) };
}

/** A name of a setting that holds a credential itself: the last word, or the one before an account's name. */
const NAMES_A_KEY = /(?:key|secret|token|credential|connection-string)(?:\.|$)/i;

const holdsKey = (settings: unknown): boolean =>
  isObject(settings) &&
  Object.entries(settings).some(([name, value]) => NAMES_A_KEY.test(name) && typeof value === "string" && value !== "");

/** Whether a table came with a storage credential beside its metadata. No value of one is read. */
export function bringsKeys(body: unknown): boolean {
  const stored = memberOf(body, "storage-credentials");
  const settings = [
    memberOf(body, "config"),
    ...(Array.isArray(stored) ? stored : []).map((each) => memberOf(each, "config")),
  ];
  return settings.some(holdsKey);
}
