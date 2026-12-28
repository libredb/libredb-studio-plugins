/**
 * What the live check puts into a server: `types`, with a document that holds each form of a value, one that holds
 * nearly nothing and one with children, and `products`, with 5,000 plain documents in two shards of a SolrCloud. A
 * SolrCloud also gets an alias of one collection, one of two, and a collection that is closed.
 */
import { closePrivate, must, type Server } from "./stack";

export const PRODUCTS = 5_000;

const FIELDS = {
  "add-field-type": [
    { name: "vec3", class: "solr.DenseVectorField", vectorDimension: 3, similarityFunction: "cosine" },
    { name: "bin", class: "solr.BinaryField" },
    { name: "daterange", class: "solr.DateRangeField" },
  ],
  "add-field": [
    { name: "blob", type: "bin", stored: true },
    { name: "embedding", type: "vec3", stored: true, indexed: true },
    { name: "during", type: "daterange", stored: true },
    { name: "hidden", type: "string", stored: false, docValues: false, indexed: true },
    { name: "title", type: "text_general", multiValued: false, stored: true },
    { name: "__proto__", type: "string", stored: true },
  ],
};

/** Written as text, so no number passes through a double. */
const TYPES = `[
{"id":"full","title":"Every type","big_l":9007199254740993,"neg_l":-9223372036854775808,"n_i":42,"d_d":0.1,
"dd_d":1234567890.12345678,"f_f":3.14,"when_dt":"2026-12-28T10:11:12.345Z","old_dt":"-0044-03-15T00:00:00Z",
"flag_b":true,"many_ss":["b","a","b"],"longs_ls":[1,9007199254740993],"loc_p":"41.01,28.97","blob":"AAH/",
"embedding":[0.1,0.2,0.3],"during":"[2026-01 TO 2026-03]","hidden":"unseen","__proto__":"p"},
{"id":"sparse","title":"Nearly nothing"},
{"id":"parent","title":"Book","kind_s":"book","chapters":[
{"id":"c1","title":"One","kind_s":"chapter","big_l":9007199254740993},{"id":"c2","title":"Two","kind_s":"chapter"}],
"cover":{"id":"cv","kind_s":"cover"}}]`;

const product = (_: unknown, at: number) => ({
  id: `p${String(at).padStart(5, "0")}`,
  name_s: `Product number ${at} of the live check`,
  category_s: ["book", "cable", "disk", "lamp"][at % 4],
  price_d: (at % 100) + 0.5,
  stock_i: at % 7,
});

export async function seed(server: Server): Promise<void> {
  if (server.mode === "cloud") {
    for (const [name, shards] of [
      ["private", 1],
      ["products", 2],
      ["types", 1],
    ] as const) {
      const create = `action=CREATE&name=${name}&numShards=${shards}&replicationFactor=1&collection.configName=_default`;
      // oxlint-disable-next-line no-await-in-loop -- one collection after the other.
      await must(server, `/admin/collections?${create}`);
    }
    await must(server, "/admin/collections?action=CREATEALIAS&name=goods&collections=products");
    await must(server, "/admin/collections?action=CREATEALIAS&name=both&collections=products,types");
  }
  await must(server, "/types/schema", FIELDS);
  await must(server, "/types/update?commit=true", TYPES);
  await must(server, "/products/update?commit=true", Array.from({ length: PRODUCTS }, product));
  if (server.mode === "cloud") await closePrivate(server);
}
