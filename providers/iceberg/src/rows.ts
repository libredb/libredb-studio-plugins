/** The columns of each command, and the row that one thing of an answer becomes. */
import type { LogEntry, PartitionField, Properties, Ref, Snapshot, Table, View } from "./answers";
import { currentIdOf, refsOf } from "./history";
import { spelled } from "./names";
import { currentVersionOf, viewSchemaOf } from "./objects";
import type { Row } from "./pages";
import {
  currentPartitioning,
  currentSchemaOf,
  type NameOf,
  type NestedField,
  partitioningText,
  pathOf,
  schemasOf,
  sortText,
  sourceNames,
  sourceOf,
  typeText,
} from "./types";
import { countCell, defaultCell, digitsOf, numberCell, timeCell } from "./values";

const list = (...names: string[]): readonly string[] => Object.freeze(names);

export const LIST_COLUMNS = list("kind", "name");
export const DESCRIBE_COLUMNS = list("property", "value");
export const PROPERTY_COLUMNS = list("name", "value");
export const SCHEMA_COLUMNS = list(
  "id",
  "name",
  "type",
  "required",
  "doc",
  "identifier",
  "initial_default",
  "write_default",
);
export const SPEC_COLUMNS = list("spec_id", "current", "field_id", "source", "transform", "name");
export const REF_COLUMNS = list(
  "name",
  "type",
  "snapshot_id",
  "written_at",
  "max_ref_age_ms",
  "min_snapshots_to_keep",
  "max_snapshot_age_ms",
);
export const SNAPSHOT_COLUMNS = list(
  "committed_at",
  "snapshot_id",
  "parent_id",
  "operation",
  "refs",
  "added_records",
  "deleted_records",
  "total_records",
  "added_data_files",
  "total_data_files",
  "total_files_size",
  "sequence_number",
  "schema_id",
  "summary",
  "manifest_list",
);
export const HISTORY_COLUMNS = list("made_current_at", "snapshot_id", "parent_id", "is_current_ancestor");

/** What `last_write` says of a table without a current snapshot. */
const NEVER = "never, or its snapshot is no longer kept";

/** The rows of a description, without those the answer has nothing for. */
const described = (rows: Readonly<Record<string, unknown>>): readonly Row[] =>
  Object.entries(rows).filter(([, value]) => value !== undefined && value !== null && value !== "");

export function tableRows(name: readonly string[], table: Table): readonly Row[] {
  const { metadata } = table;
  const { snapshots = [], properties = {} } = metadata;
  const currentId = currentIdOf(metadata);
  const current = snapshots.find(({ "snapshot-id": id }) => digitsOf(id) === currentId);
  const figures = current?.summary ?? {};
  const nameOf = sourceNames(metadata);
  const orders = metadata["sort-orders"] ?? [];
  const orderId = metadata["default-sort-order-id"];
  const order = orders.find(
    ({ "order-id": id }) => id !== undefined && orderId !== undefined && digitsOf(id) === digitsOf(orderId),
  );
  const named = (wanted: string): string =>
    refsOf(metadata)
      .filter(([, { type }]) => type === wanted)
      .map(([ref]) => ref)
      .join(", ");
  return described({
    kind: "table",
    name: spelled(name),
    table_uuid: metadata["table-uuid"],
    format_version: numberCell(metadata["format-version"]),
    location: metadata.location,
    metadata_location: table["metadata-location"],
    last_write: timeCell(current?.["timestamp-ms"]) ?? NEVER,
    last_operation: figures.operation,
    current_snapshot_id: numberCell(currentId === undefined ? undefined : metadata["current-snapshot-id"]),
    records: countCell(figures["total-records"]),
    data_files: countCell(figures["total-data-files"]),
    delete_files: countCell(figures["total-delete-files"]),
    files_size_bytes: countCell(figures["total-files-size"]),
    columns: currentSchemaOf(metadata)?.fields.length,
    current_schema_id: numberCell(metadata["current-schema-id"]),
    schemas: schemasOf(metadata).length,
    partitioning: partitioningText(currentPartitioning(metadata) ?? [], nameOf),
    sort_order: order === undefined ? undefined : sortText(order, nameOf),
    branches: named("branch"),
    tags: named("tag"),
    comment: properties.comment,
  });
}

export function viewRows(name: readonly string[], { metadata }: View): readonly Row[] {
  const { versions = [], properties = {} } = metadata;
  const current = currentVersionOf(metadata);
  const times = versions.map((each) => each["timestamp-ms"]).filter((each) => typeof each === "number");
  return described({
    kind: "view",
    name: spelled(name),
    view_uuid: metadata["view-uuid"],
    format_version: numberCell(metadata["format-version"]),
    location: metadata.location,
    current_version_id: numberCell(metadata["current-version-id"]),
    created_at: timeCell(times.length === 0 ? undefined : times.reduce((a, b) => Math.min(a, b))),
    default_namespace: spelled(current?.["default-namespace"] ?? []),
    dialects: (current?.representations ?? [])
      .map(({ dialect }) => dialect)
      .filter((dialect) => dialect !== undefined)
      .join(", "),
    columns: viewSchemaOf(metadata)?.fields.length,
    comment: properties.comment,
  });
}

export const namespaceRows = (name: readonly string[], properties: Properties | undefined): readonly Row[] =>
  described({
    kind: "namespace",
    name: spelled(name),
    location: properties?.location,
    comment: properties?.comment,
    properties: properties === undefined ? undefined : Object.keys(properties).length,
  });

export const fieldRow = (field: NestedField, identifiers: ReadonlySet<string>): Row => [
  numberCell(field.id),
  pathOf(field),
  typeText(field.type),
  field.required ?? false,
  field.doc ?? null,
  field.id !== undefined && identifiers.has(digitsOf(field.id)),
  defaultCell(field["initial-default"]),
  defaultCell(field["write-default"]),
];

export interface SpecField {
  readonly specId: number | string | null;
  readonly isCurrent: boolean;
  readonly field: PartitionField;
}

export const specRow = ({ specId, isCurrent, field }: SpecField, nameOf: NameOf): Row => [
  specId,
  isCurrent,
  numberCell(field["field-id"]),
  sourceOf(field, nameOf),
  field.transform,
  field.name ?? null,
];

export const refRow = ([name, ref]: readonly [string, Ref], snapshot: Snapshot | undefined): Row => [
  name,
  ref.type ?? null,
  numberCell(ref["snapshot-id"]),
  timeCell(snapshot?.["timestamp-ms"]),
  numberCell(ref["max-ref-age-ms"]),
  numberCell(ref["min-snapshots-to-keep"]),
  numberCell(ref["max-snapshot-age-ms"]),
];

/** The parent's id as a cell, where the first snapshot may name none as -1. */
const parentCell = (snapshot: Snapshot | undefined): number | string | null => {
  const parent = snapshot?.["parent-snapshot-id"];
  return parent === -1 ? null : numberCell(parent);
};

export function snapshotRow(snapshot: Snapshot, refs: readonly string[] = []): Row {
  const { summary = {} } = snapshot;
  return [
    timeCell(snapshot["timestamp-ms"]),
    numberCell(snapshot["snapshot-id"]),
    parentCell(snapshot),
    summary.operation ?? null,
    refs.length === 0 ? null : refs.join(", "),
    countCell(summary["added-records"]),
    countCell(summary["deleted-records"]),
    countCell(summary["total-records"]),
    countCell(summary["added-data-files"]),
    countCell(summary["total-data-files"]),
    countCell(summary["total-files-size"]),
    numberCell(snapshot["sequence-number"]),
    numberCell(snapshot["schema-id"]),
    snapshot.summary ?? null,
    snapshot["manifest-list"] ?? null,
  ];
}

export const historyRow = (entry: LogEntry, snapshot: Snapshot | undefined, isAncestor: boolean | undefined): Row => [
  timeCell(entry["timestamp-ms"]),
  numberCell(entry["snapshot-id"]),
  parentCell(snapshot),
  isAncestor ?? null,
];
