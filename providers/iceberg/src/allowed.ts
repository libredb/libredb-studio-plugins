/**
 * Which values of a property may be shown. A table's, a view's and a namespace's properties and a snapshot's summary are
 * free maps, and a catalog may keep a credential in one. So a value is shown only where its name is one that Iceberg
 * documents for such a map, or one of the few that engines and catalogs give a plain meaning; of any other property the
 * name alone is shown. A list of names to leave out would let through the one nobody knows yet.
 *
 * The names are those of Apache Iceberg 1.12.0: `TableProperties`, `ViewProperties`, `SnapshotSummary` and the pages
 * about configuration. One that ends with a dot stands for every name that begins with it.
 */

export type PropertiesOf = "table" | "view" | "namespace" | "summary";

const TABLE = [
  "comment",
  "commit.manifest-merge.enabled",
  "commit.manifest.min-count-to-merge",
  "commit.manifest.target-size-bytes",
  "commit.retry.max-wait-ms",
  "commit.retry.min-wait-ms",
  "commit.retry.num-retries",
  "commit.retry.total-timeout-ms",
  "commit.status-check.max-wait-ms",
  "commit.status-check.min-wait-ms",
  "commit.status-check.num-retries",
  "commit.status-check.total-timeout-ms",
  "compatibility.snapshot-id-inheritance.enabled",
  "engine.hive.enabled",
  "engine.hive.lock-enabled",
  "gc.enabled",
  "history.expire.max-ref-age-ms",
  "history.expire.max-snapshot-age-ms",
  "history.expire.min-snapshots-to-keep",
  "identifier-fields.rely",
  "owner",
  "read.data-planning-mode",
  "read.delete-planning-mode",
  "read.orc.vectorization.batch-size",
  "read.orc.vectorization.enabled",
  "read.parquet.vectorization.batch-size",
  "read.parquet.vectorization.enabled",
  "read.split.adaptive-size.enabled",
  "read.split.metadata-target-size",
  "read.split.open-file-cost",
  "read.split.planning-lookback",
  "read.split.target-size",
  "schema.name-mapping.default",
  "write.avro.compression-codec",
  "write.avro.compression-level",
  "write.data.path",
  "write.delete.avro.compression-codec",
  "write.delete.avro.compression-level",
  "write.delete.distribution-mode",
  "write.delete.format.default",
  "write.delete.granularity",
  "write.delete.isolation-level",
  "write.delete.mode",
  "write.delete.orc.block-size-bytes",
  "write.delete.orc.compression-codec",
  "write.delete.orc.compression-strategy",
  "write.delete.orc.stripe-size-bytes",
  "write.delete.orc.vectorized.batch-size",
  "write.delete.parquet.compression-codec",
  "write.delete.parquet.compression-level",
  "write.delete.parquet.dict-size-bytes",
  "write.delete.parquet.page-row-limit",
  "write.delete.parquet.page-size-bytes",
  "write.delete.parquet.page-version",
  "write.delete.parquet.row-group-check-max-record-count",
  "write.delete.parquet.row-group-check-min-record-count",
  "write.delete.parquet.row-group-size-bytes",
  "write.delete.target-file-size-bytes",
  "write.distribution-mode",
  "write.folder-storage.path",
  "write.format.default",
  "write.location-provider.impl",
  "write.manifest.compression-codec",
  "write.manifest.compression-level",
  "write.merge.distribution-mode",
  "write.merge.isolation-level",
  "write.merge.mode",
  "write.metadata.compression-codec",
  "write.metadata.delete-after-commit.enabled",
  "write.metadata.metrics.column.",
  "write.metadata.metrics.default",
  "write.metadata.metrics.max-inferred-column-defaults",
  "write.metadata.path",
  "write.metadata.previous-versions-max",
  "write.object-storage.enabled",
  "write.object-storage.partitioned-paths",
  "write.object-storage.path",
  "write.orc.block-size-bytes",
  "write.orc.bloom.filter.columns",
  "write.orc.bloom.filter.fpp",
  "write.orc.compression-codec",
  "write.orc.compression-strategy",
  "write.orc.stripe-size-bytes",
  "write.orc.vectorized.batch-size",
  "write.parquet.bloom-filter-adaptive-enabled",
  "write.parquet.bloom-filter-enabled.column.",
  "write.parquet.bloom-filter-fpp.column.",
  "write.parquet.bloom-filter-max-bytes",
  "write.parquet.bloom-filter-ndv.column.",
  "write.parquet.compression-codec",
  "write.parquet.compression-level",
  "write.parquet.dict-encoding-enabled.column.",
  "write.parquet.dict-size-bytes",
  "write.parquet.page-row-limit",
  "write.parquet.page-size-bytes",
  "write.parquet.page-version",
  "write.parquet.row-group-check-max-record-count",
  "write.parquet.row-group-check-min-record-count",
  "write.parquet.row-group-size-bytes",
  "write.parquet.row-group-size-track-uncompressed",
  "write.parquet.shred-variants",
  "write.parquet.stats-enabled.column.",
  "write.parquet.variant-inference-buffer-size",
  "write.spark.accept-any-schema",
  "write.spark.advisory-partition-size-bytes",
  "write.spark.auto-schema-evolution.enabled",
  "write.spark.fanout.enabled",
  "write.summary.partition-limit",
  "write.target-file-size-bytes",
  "write.update.distribution-mode",
  "write.update.isolation-level",
  "write.update.mode",
  "write.upsert.enabled",
  "write.wap.enabled",
];

const VIEW = [
  "comment",
  "owner",
  "replace.drop-dialect.allowed",
  "version.history.num-entries",
  "write.metadata.compression-codec",
  "write.metadata.path",
];

const NAMESPACE = ["comment", "description", "location", "owner"];

const SUMMARY = [
  "added-data-files",
  "added-delete-files",
  "added-dvs",
  "added-equality-delete-files",
  "added-equality-deletes",
  "added-files-size",
  "added-position-delete-files",
  "added-position-deletes",
  "added-records",
  "changed-partition-count",
  "deleted-data-files",
  "deleted-duplicate-files",
  "deleted-records",
  "engine-name",
  "engine-version",
  "entries-processed",
  "iceberg-version",
  "manifests-created",
  "manifests-kept",
  "manifests-replaced",
  "operation",
  "partition-summaries-included",
  "partitions.",
  "published-wap-id",
  "removed-delete-files",
  "removed-dvs",
  "removed-equality-delete-files",
  "removed-equality-deletes",
  "removed-files-size",
  "removed-position-delete-files",
  "removed-position-deletes",
  "replace-partitions",
  "source-snapshot-id",
  "spark.app.id",
  "total-data-files",
  "total-delete-files",
  "total-equality-deletes",
  "total-files-size",
  "total-position-deletes",
  "total-records",
  "wap.id",
];

interface Allowed {
  readonly names: ReadonlySet<string>;
  /** What a name may begin with, with more behind it. */
  readonly beginnings: readonly string[];
}

const allowed = (names: readonly string[]): Allowed => ({
  names: new Set(names.filter((name) => !name.endsWith("."))),
  beginnings: names.filter((name) => name.endsWith(".")),
});

const ALLOWED: Readonly<Record<PropertiesOf, Allowed>> = Object.freeze({
  table: allowed(TABLE),
  view: allowed(VIEW),
  namespace: allowed(NAMESPACE),
  summary: allowed(SUMMARY),
});

/** What stands in the place of a value that is not shown. */
export const WITHHELD = "(withheld)";

export function isAllowed(of: PropertiesOf, name: string): boolean {
  const { names, beginnings } = ALLOWED[of];
  return names.has(name) || beginnings.some((each) => name.length > each.length && name.startsWith(each));
}

const ADDRESS = /^\s*[A-Za-z][A-Za-z0-9+.:-]*:\//;

/**
 * A location as it may be shown. A query or a fragment may hold a signature, and what stands before the host a password:
 * `container@account.dfs.core.windows.net` has none, and `key:secret@bucket` has one. So behind a `:` only a port may
 * follow, since a password with a `/` in it ends before its `@`.
 */
export function plainLocation(text: string): string {
  const [, authority = ""] = /^(?:[^:/]*:)+\/+(?:\[[^\]/]*\])?([^/]*)/.exec(text) ?? [];
  return /[?#\p{Cc}]/u.test(text) || /:(?!\d*$)/.test(authority) ? WITHHELD : text;
}

/** The value of the property `name` as it may be shown. */
export function propertyShown(of: PropertiesOf, name: string, value: string): string {
  if (!isAllowed(of, name)) return WITHHELD;
  return ADDRESS.test(value) ? plainLocation(value) : value;
}
