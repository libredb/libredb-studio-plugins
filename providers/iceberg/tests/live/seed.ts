/**
 * The data the checks read, written to one catalog by its administrator: tables of known snapshots with secrets planted
 * in their properties, a view, nested namespaces, a list longer than a page, and every odd name the catalog takes.
 */
import type { Admin, Told } from "./admin";
import { factsOf } from "./admin";
import { BUCKET, type Stack } from "./stack";

/** The first whole number a double cannot hold. */
export const FIRST_ID = BigInt("9007199254740993");
const FIRST_TIME = Date.UTC(2025, 0, 1);
export const PLANTED = ["planted-namespace-4711", "planted-table-4711", "planted-unknown-4711"] as const;

/** Names a catalog may refuse, and that the package has to ask for whole. */
const ODD_NAMES = [
  ...["a.b", "it's", 'say "x"', "with blank", "a/b", "50%", "a%2Fb", "a%252Fb", "a+b", "a#b", "a?b", "a&b=c", "a\\b"],
  ...["größe", "表", "😀", "..", ".", "...", "-x", "a:b", "a;b", "a|b", "A", "a", "'", "a\u001fb"],
  ...["tables", "views", "namespaces", "register", "credentials"],
] as const;

const field = (id: number, name: string, type: unknown, more: object = {}) => ({
  id,
  name,
  type,
  required: false,
  ...more,
});
const FIELDS = [
  field(1, "id", "long", { required: true, doc: "the order's number" }),
  field(2, "placed", "timestamptz"),
  field(3, "amount", "decimal(10,2)"),
  field(4, "customer", { type: "struct", fields: [field(5, "name", "string"), field(6, "city", "string")] }),
  field(7, "tags", { type: "list", "element-id": 8, element: "string", "element-required": false }),
];
const SCHEMA = { type: "struct", "schema-id": 0, "identifier-field-ids": [1], fields: FIELDS };

/** The metadata of a table with `count` snapshots, as a writer leaves it. No data file stands behind it. */
function metadataOf(location: string, count: number, properties: Readonly<Record<string, string>> = {}): string {
  const id = (at: number): string => String(FIRST_ID + BigInt(7_919 * at));
  const snapshots = Array.from({ length: count }, (_, at) => {
    const parent = at === 0 ? "" : `"parent-snapshot-id":${id(at - 1)},`;
    const summary = {
      operation: "append",
      "added-records": "10",
      "total-records": String(10 * (at + 1)),
      "total-data-files": String(at + 1),
    };
    const list = `${location}/metadata/snap-${id(at)}.avro`;
    return `{"snapshot-id":${id(at)},${parent}"sequence-number":${at + 1},"timestamp-ms":${FIRST_TIME + 60_000 * at},"manifest-list":"${list}","schema-id":0,"summary":${JSON.stringify(summary)}}`;
  });
  const log = snapshots.map((_, at) => `{"snapshot-id":${id(at)},"timestamp-ms":${FIRST_TIME + 60_000 * at}}`);
  const refs: string[] = [];
  if (count > 0) refs.push(`"main":{"snapshot-id":${id(count - 1)},"type":"branch"}`);
  if (count > 2) refs.push(`"first":{"snapshot-id":${id(0)},"type":"tag","max-ref-age-ms":864000000}`);
  const rest = {
    "format-version": 2,
    "table-uuid": crypto.randomUUID(),
    location,
    "last-sequence-number": count,
    "last-updated-ms": FIRST_TIME + 60_000 * Math.max(count - 1, 0),
    "last-column-id": 8,
    "current-schema-id": 0,
    schemas: [SCHEMA],
    "default-spec-id": 0,
    "partition-specs": [
      {
        "spec-id": 0,
        fields: [
          { "source-id": 2, "field-id": 1_000, name: "placed_day", transform: "day" },
          { "source-id": 1, "field-id": 1_001, name: "id_bucket", transform: "bucket[16]" },
        ],
      },
    ],
    "last-partition-id": 1_001,
    "default-sort-order-id": 0,
    "sort-orders": [{ "order-id": 0, fields: [] }],
    properties,
    statistics: [],
    "partition-statistics": [],
    "metadata-log": [],
  };
  const current = count === 0 ? "" : `"current-snapshot-id":${id(count - 1)},`;
  return `${JSON.stringify(rest).slice(0, -1)},${current}"refs":{${refs.join(",")}},"snapshots":[${snapshots.join(",")}],"snapshot-log":[${log.join(",")}]}`;
}

export interface Seeded {
  /** The odd names the catalog took, of namespaces and of tables in `shop`. */
  readonly oddNamespaces: readonly string[];
  readonly oddTables: readonly string[];
  readonly large: number;
}

const made = ({ status }: Told): boolean => status === 200 || status === 201;

function must(what: string, told: Told): void {
  if (!made(told)) throw new Error(`${what}: ${told.status} ${told.text.slice(0, 300)}`);
}

/** Writes everything to the catalog of `stack`. `many` is the count of the plain namespaces beside the others. */
export async function seed(stack: Stack, admin: Admin, many: number, large: number): Promise<Seeded> {
  const { product, storePort, store } = stack;
  const facts = factsOf(product);
  const isUnity = product === "unity-catalog-0.8.0";
  const files = isUnity
    ? undefined
    : new Bun.S3Client({
        accessKeyId: store.id,
        secretAccessKey: store.secret,
        endpoint: `http://127.0.0.1:${storePort}`,
        bucket: BUCKET,
      });
  let count = 0;
  const namespace = (parts: readonly string[], properties: Readonly<Record<string, string>> = {}) =>
    admin.go("POST", "namespaces", { namespace: parts, properties });
  const spelled = (parts: readonly string[]) => parts.map(encodeURIComponent).join(admin.separator);

  async function table(parts: readonly string[], name: string, snapshots: number, properties = {}): Promise<Told> {
    count += 1;
    // The bucket of SeaweedFS takes files of tables alone, below the namespace and a name.
    const key = product === "seaweedfs-4.60" ? `${parts.join(".")}/t${count}` : `main/${parts.join("/")}/t${count}`;
    const location = `s3://${BUCKET}/${key}`;
    const at = `namespaces/${spelled(parts)}`;
    if (files === undefined) return tableOfUnity(at, name, snapshots, properties);
    const file = `${key}/metadata/00001-live.metadata.json`;
    await files.write(file, metadataOf(location, snapshots, properties));
    return admin.go("POST", `${at}/register`, { name, "metadata-location": `s3://${BUCKET}/${file}` });
  }

  /** Unity Catalog registers no file, so the snapshots are committed to a table it made. */
  async function tableOfUnity(at: string, name: string, snapshots: number, properties: object): Promise<Told> {
    const told = await admin.go("POST", `${at}/tables`, { name, schema: SCHEMA });
    if (!made(told)) return told;
    const base = Number(told.json.metadata["last-updated-ms"]);
    const all = JSON.parse(
      metadataOf("file:///tmp/ice", snapshots).replaceAll(/("(?:parent-)?snapshot-id"):(\d+)/g, '$1:"$2"'),
    ).snapshots as Record<string, unknown>[];
    for (let from = 0; from === 0 || from < snapshots; from += 1_000) {
      const part = all.slice(from, from + 1_000);
      const updates: object[] = part.map((each, within) => ({
        action: "add-snapshot",
        snapshot: { ...each, "timestamp-ms": base + from + within + 1 },
      }));
      if (from === 0) updates.push({ action: "set-properties", updates: properties });
      const last = part.at(-1);
      if (last !== undefined) {
        updates.push({
          action: "set-snapshot-ref",
          "ref-name": "main",
          type: "branch",
          "snapshot-id": last["snapshot-id"],
        });
      }
      const text = JSON.stringify({ requirements: [], updates }).replaceAll(
        /("(?:parent-)?snapshot-id"):"(\d+)"/g,
        "$1:$2",
      );
      // oxlint-disable-next-line no-await-in-loop -- a commit stands on the one before it.
      must(`commit ${name}`, await admin.go("POST", `${at}/tables/${encodeURIComponent(name)}`, text));
    }
    return told;
  }

  must("shop", await namespace(["shop"], { owner: "trial", "s3.secret-access-key": PLANTED[0] }));
  const planted = { comment: "orders of the shop", "s3.secret-access-key": PLANTED[1], "my.unknown.name": PLANTED[2] };
  must("orders", await table(["shop"], "orders", 5, planted));
  must("customers", await table(["shop"], "customers", 0));
  if (facts.nested) {
    must("shop.eu", await namespace(["shop", "eu"]));
    must("deep", await table(["shop", "eu"], "deep", 1));
  }
  if (facts.views) {
    const representations = [
      { type: "sql", sql: "SELECT id, amount\nFROM orders", dialect: "spark" },
      { type: "sql", sql: "SELECT id FROM orders", dialect: "trino" },
    ];
    const version = {
      "version-id": 1,
      "timestamp-ms": FIRST_TIME,
      "schema-id": 0,
      summary: { "engine-name": "spark" },
      "default-namespace": ["shop"],
      representations,
    };
    const view = {
      name: "big_orders",
      schema: { type: "struct", "schema-id": 0, fields: FIELDS.slice(0, 1) },
      "view-version": version,
      properties: { comment: "the large ones" },
    };
    must("the view", await admin.go("POST", "namespaces/shop/views", view));
  }
  must("lab", await namespace(["lab"]));
  if (large > 0) must("the large table", await table(["lab"], "large", large));

  const oddNamespaces: string[] = [];
  const oddTables: string[] = [];
  for (const name of ODD_NAMES) {
    // oxlint-disable-next-line no-await-in-loop -- one name after another, so that a refusal is that of its name.
    if (made(await namespace([name]))) oddNamespaces.push(name);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    if (made(await table(["shop"], name, 1))) oddTables.push(name);
  }
  for (let at = 0; at < many; at += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one after another.
    must("a namespace", await namespace([`n${String(at).padStart(3, "0")}`]));
  }
  return { oddNamespaces, oddTables, large };
}
