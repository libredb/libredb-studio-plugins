/** What the live check's servers hold: collections with their documents, what else they keep of searches, and keys. */
import { createHmac } from "node:crypto";
import { ask, must, type Server } from "./stack";

export const ORDERS = 5_000;
export const VECTORS = 300;
const REGIONS = ["eu", "us", "asia"];

const lines = (documents: readonly object[]): string => documents.map((each) => JSON.stringify(each)).join("\n");

const orders = Array.from({ length: ORDERS }, (_, n) => ({
  id: String(n),
  name: `order ${n}`,
  region: REGIONS[n % 3],
  amount: (n % 100) * 1.5,
  n,
}));

/** Written as text, since JavaScript would change some of the numbers. */
const TYPES = `{"id":"1","s":"Every type","i32":7,"i64":9007199254740993,"least":-9223372036854775808,"f":0.1,"b":true,"geo":[48.85,2.29],"sa":["a","b"],"ia":[1,9007199254740993],"free":{"a":{"b":9007199254740993}},"most":18446744073709551615,"past":18446744073709551616,"half":1.10}
{"id":"2","s":"Another","i32":-1,"i64":1,"f":2,"b":false,"none":null}`;

const COLLECTIONS: readonly (readonly [
  schema: { readonly name: string; readonly [member: string]: unknown },
  documents: string,
])[] = [
  [
    {
      name: "orders",
      fields: [
        { name: "name", type: "string" },
        { name: "region", type: "string", facet: true, sort: true },
        { name: "amount", type: "float", facet: true },
        { name: "n", type: "int32" },
      ],
    },
    lines(orders),
  ],
  [
    {
      name: "types",
      enable_nested_fields: true,
      fields: [
        { name: "s", type: "string", infix: true },
        { name: "i32", type: "int32" },
        { name: "i64", type: "int64" },
        { name: "f", type: "float" },
        { name: "b", type: "bool" },
        { name: "geo", type: "geopoint", optional: true },
        { name: "sa", type: "string[]", optional: true },
        { name: "free", type: "object", optional: true },
        { name: "hidden", type: "string", optional: true, store: false },
      ],
    },
    TYPES,
  ],
  [
    { name: "auto", enable_nested_fields: true, fields: [{ name: ".*", type: "auto" }] },
    lines([
      { id: "1", title: "First", person: { name: "Ann", age: 30 }, year: 1990 },
      { id: "2", title: "Second", other: 2.5 },
    ]),
  ],
  [
    {
      name: "vectors",
      fields: [
        { name: "t", type: "string" },
        { name: "v", type: "float[]", num_dim: 4 },
      ],
    },
    lines(
      Array.from({ length: VECTORS }, (_, at) => ({
        id: String(at),
        t: `doc ${at}`,
        v: [0, 1, 2, 3].map((part) => ((at * 37 + part) % 97) / 97),
      })),
    ),
  ],
  [
    { name: "shop", fields: [{ name: "name", type: "string" }] },
    lines(Array.from({ length: 20 }, (_, at) => ({ id: String(at), name: `thing ${at}` }))),
  ],
  [
    {
      name: "notes",
      fields: [
        { name: "text", type: "string" },
        { name: "order_id", type: "string", reference: "orders.id" },
      ],
    },
    lines([{ id: "n1", text: "late", order_id: "5" }]),
  ],
  [{ name: "empty", fields: [{ name: "a", type: "string" }] }, ""],
  [{ name: "a/b c", fields: [{ name: "a", type: "string" }] }, ""],
  [{ name: "..", fields: [{ name: "a", type: "string" }] }, ""],
];

/** What a curation of `shop` does to a search for every document. */
const CURATION = {
  id: "pin",
  rule: { query: "*", match: "exact" },
  includes: [{ id: "3", position: 1 }],
  excludes: [{ id: "19" }],
};

export async function seed(server: Server): Promise<void> {
  const put = (path: string, body: object) => must(server, path, { method: "PUT", body });
  for (const [schema, documents] of COLLECTIONS) {
    /* oxlint-disable no-await-in-loop -- one collection after the other, in the order of the list. */
    await must(server, "/collections", { body: schema });
    if (documents === "") continue;
    const path = `/collections/${encodeURIComponent(schema.name)}/documents/import?action=create`;
    const response = await importOf(server, path, documents);
    if (response.includes('"success":false')) throw new Error(`${schema.name}: ${response.slice(0, 500)}`);
    /* oxlint-enable no-await-in-loop */
  }
  await put("/aliases/all%20orders", { collection_name: "orders" });
  await put("/aliases/dangling", { collection_name: "not there" });
  await put("/presets/list%20view", { value: { q: "*", limit: 2, sort_by: "amount:desc" } });
  await put("/stopwords/common", { stopwords: ["the", "a"], locale: "en" });
  const synonyms = { id: "words", synonyms: ["thing", "item"] };
  if (server.version.startsWith("29.")) {
    await put("/collections/shop/synonyms/words", synonyms);
    await put("/collections/shop/overrides/pin", CURATION);
  } else {
    await put("/synonym_sets/words", { items: [synonyms] });
    await put("/curation_sets/shop", { items: [CURATION] });
    await must(server, "/collections/shop", {
      method: "PATCH",
      body: { synonym_sets: ["words"], curation_sets: ["shop"] },
    });
  }
  await must(server, "/collections", {
    body: {
      name: "popular",
      fields: [
        { name: "q", type: "string" },
        { name: "count", type: "int32" },
      ],
    },
  });
  const rule = server.version.startsWith("29.")
    ? { params: { source: { collections: ["orders"] }, destination: { collection: "popular" }, limit: 100 } }
    : { collection: "orders", event_type: "search", params: { destination_collection: "popular", limit: 100 } };
  await must(server, "/analytics/rules", { body: { name: "popular", type: "popular_queries", ...rule } });
}

/** Imports `documents`, each a line of its own, and answers what the server says of each. */
async function importOf(server: Server, path: string, documents: string): Promise<string> {
  return (await ask(server, path, { body: documents })).text();
}

const READS = [
  "documents:search",
  "collections:list",
  "collections:get",
  "aliases:list",
  "synonym_sets:list",
  "curation_sets:list",
  "synonyms:get",
  "overrides:get",
  "presets:list",
  "stopwords:list",
  "analytics/rules:list",
  "debug:list",
  "stats.json:list",
  "metrics.json:list",
];

interface KeyMade {
  readonly actions: readonly string[];
  readonly collections: readonly string[];
}

const KEYS: Readonly<Record<string, KeyMade>> = {
  reader: { actions: READS, collections: ["*"] },
  ofTwo: { actions: READS, collections: ["orders", "shop"] },
  searcher: { actions: ["documents:search"], collections: ["*"] },
  ofOne: { actions: ["documents:search"], collections: ["orders"] },
};

/** A scoped key, as an application makes one of a key that may only search. */
function scopedKey(parent: string, parameters: object): string {
  const text = JSON.stringify(parameters);
  const digest = createHmac("sha256", parent).update(text).digest("base64");
  return Buffer.from(`${digest}${parent.slice(0, 4)}${text}`).toString("base64");
}

/** Makes the keys: some of the server's own, one without each action, and two scoped ones. */
export async function makeKeys(server: Server): Promise<Readonly<Record<string, string>>> {
  const without = READS.map((action): readonly [string, KeyMade] => [
    `without ${action}`,
    { actions: READS.filter((each) => each !== action), collections: ["*"] },
  ]);
  const keys: Record<string, string> = {};
  for (const [name, made] of [...Object.entries(KEYS), ...without]) {
    // oxlint-disable-next-line no-await-in-loop -- one key after the other.
    keys[name] = (await must(server, "/keys", { body: { ...made, description: name } })).value;
  }
  const searcher = keys.searcher as string;
  keys.bounded = scopedKey(searcher, { filter_by: "region:=eu", limit_hits: 7 });
  keys.late = scopedKey(searcher, { expires_at: 1 });
  return keys;
}
