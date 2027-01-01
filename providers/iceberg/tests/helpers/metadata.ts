/** Tables and views in the form the live catalogs answer them in (tests/fixtures). */

/** The time of the first snapshot of a table made here. */
export const FIRST_TIME = Date.UTC(2027, 0, 1, 13, 12, 10, 284);

/** The snapshots of a table, oldest first, each the parent of the next. */
export const snapshots = (count: number) =>
  Array.from({ length: count }, (_, at) => ({
    "sequence-number": at + 1,
    "snapshot-id": 1_000 + at,
    ...(at === 0 ? {} : { "parent-snapshot-id": 999 + at }),
    "timestamp-ms": FIRST_TIME + at * 1_000,
    summary: {
      operation: "append",
      "added-data-files": "1",
      "added-records": "3",
      "total-records": String(3 * (at + 1)),
      "total-data-files": String(at + 1),
      "total-files-size": "9007199254740993",
    },
    "manifest-list": `s3://lake/shop/orders/metadata/snap-${1_000 + at}.avro`,
    "schema-id": 1,
  }));

export const SCHEMAS = [
  { type: "struct", "schema-id": 0, fields: [{ id: 1, name: "id", type: "long", required: true }] },
  {
    type: "struct",
    "schema-id": 1,
    "identifier-field-ids": [1],
    fields: [
      { id: 1, name: "id", type: "long", required: true, doc: "the order's number" },
      { id: 2, name: "placed", type: "timestamptz", required: false },
      { id: 3, name: "price", type: "decimal(10, 2)", required: false, "write-default": "0.00" },
      {
        id: 4,
        name: "customer",
        required: false,
        type: { type: "struct", fields: [{ id: 5, name: "city", type: "string", required: false }] },
      },
      {
        id: 6,
        name: "tags",
        required: false,
        type: { type: "list", "element-id": 7, element: "string", "element-required": true },
      },
      {
        id: 8,
        name: "extra",
        required: false,
        type: { type: "map", "key-id": 9, key: "string", "value-id": 10, value: "int", "value-required": false },
      },
    ],
  },
];

/** A table with `count` snapshots, as `loadTable` answers it. `more` are members of its metadata. */
export function table(count = 2, more: Readonly<Record<string, unknown>> = {}) {
  const all = snapshots(count);
  const last = all.at(-1);
  return {
    "metadata-location": "s3://lake/shop/orders/metadata/v3.json",
    metadata: {
      "format-version": 2,
      "table-uuid": "0f1a7f6e-0000-4000-8000-000000000001",
      location: "s3://lake/shop/orders",
      "last-sequence-number": count,
      "last-updated-ms": FIRST_TIME + 999_999,
      "last-column-id": 10,
      "current-schema-id": 1,
      schemas: SCHEMAS,
      "default-spec-id": 1,
      "partition-specs": [
        { "spec-id": 0, fields: [] },
        {
          "spec-id": 1,
          fields: [
            { name: "placed_day", transform: "day", "source-id": 2, "field-id": 1000 },
            { name: "id_bucket", transform: "bucket[16]", "source-id": 1, "field-id": 1001 },
          ],
        },
      ],
      "last-partition-id": 1001,
      "default-sort-order-id": 1,
      "sort-orders": [
        { "order-id": 0, fields: [] },
        {
          "order-id": 1,
          fields: [{ transform: "identity", "source-id": 2, direction: "desc", "null-order": "nulls-last" }],
        },
      ],
      properties: { owner: "ada", "write.format.default": "parquet", comment: "the orders" },
      ...(last === undefined ? {} : { "current-snapshot-id": last["snapshot-id"] }),
      refs: last === undefined ? {} : { main: { "snapshot-id": last["snapshot-id"], type: "branch" } },
      snapshots: all,
      statistics: [{ "statistics-path": "s3://lake/stats?X-Amz-Signature=planted" }],
      "snapshot-log": all.map((each) => ({
        "snapshot-id": each["snapshot-id"],
        "timestamp-ms": each["timestamp-ms"],
      })),
      "metadata-log": [],
      ...more,
    },
    config: {},
  };
}

/** A view of two dialects, as `loadView` answers it. */
export const view = (more: Readonly<Record<string, unknown>> = {}) => ({
  "metadata-location": "s3://lake/shop/big/metadata/v1.json",
  metadata: {
    "view-uuid": "0f1a7f6e-0000-4000-8000-000000000002",
    "format-version": 1,
    location: "s3://lake/shop/big",
    schemas: [SCHEMAS[0]],
    "current-version-id": 2,
    versions: [
      { "version-id": 1, "timestamp-ms": FIRST_TIME, "schema-id": 0, summary: {}, representations: [] },
      {
        "version-id": 2,
        "timestamp-ms": FIRST_TIME + 1_000,
        "schema-id": 0,
        summary: { "engine-name": "spark" },
        "default-namespace": ["shop"],
        representations: [
          { type: "sql", sql: "SELECT id FROM orders", dialect: "spark" },
          { type: "sql", sql: 'SELECT "id" FROM orders', dialect: "trino" },
        ],
      },
    ],
    "version-log": [{ "version-id": 1, "timestamp-ms": FIRST_TIME }],
    properties: { comment: "the big ones" },
    ...more,
  },
  config: {},
});

/** The catalog most tests read. */
export const SHOP = Object.freeze({
  shop: {
    properties: { location: "s3://lake/shop", comment: "the shop" },
    tables: { orders: table(3), empty: table(0) },
    views: { big: view() },
  },
  "shop/eu": { tables: { orders: table(1) } },
  logs: {},
});
