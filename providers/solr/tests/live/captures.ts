/**
 * Writes the fixtures the package's tests replay: a server's answers to the requests of the package's own table, and
 * its refusals, each as the text the server sent. The addresses and the host's name of the container are replaced.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { routeOf, type RouteName, type SolrRequest, targetOf } from "../../src/routes";
import { ask, type Server } from "./stack";

const COMMON: readonly SolrRequest[] = [
  { route: "system" },
  { route: "uniqueKey", name: "types" },
  { route: "fields", name: "types" },
  { route: "indexFields", name: "types" },
  { route: "schema", name: "types" },
  { route: "uniqueKey", name: "products" },
  { route: "select", name: "types", body: '{"query":"*:*","sort":"id asc","limit":10}' },
  { route: "select", name: "types", body: '{"query":"id:parent","fields":"*,[child]","limit":1}' },
  {
    route: "select",
    name: "types",
    body: '{"query":"title:type","fields":["id","title"],"params":{"hl":true,"hl.fl":"title"},"limit":1}',
  },
  {
    route: "select",
    name: "products",
    body: '{"query":"*:*","sort":"score desc,id asc","limit":2,"params":{"cursorMark":"*"}}',
  },
  {
    route: "select",
    name: "products",
    body: '{"query":"*:*","facet":{"top":"max(price_d)","categories":{"type":"terms","field":"category_s","limit":2,"numBuckets":true,"facet":{"least":"min(stock_i)"}},"prices":{"type":"range","field":"price_d","start":0,"end":100,"gap":50,"other":"all"}},"limit":0}',
  },
  { route: "select", name: "products", body: '{"query":"*:*","limit":0}' },
  { route: "update", name: "types", options: { commit: "true" }, body: '[{"id":"written"}]' },
  { route: "update", name: "types", options: { commit: "true" }, body: '{"delete":["written"]}' },
];
const CLOUD: readonly SolrRequest[] = [
  { route: "collections" },
  { route: "aliases" },
  { route: "liveNodes" },
  { route: "collectionState", name: "types" },
  { route: "collectionSize", name: "products" },
  { route: "cancel", name: "products", options: { queryUUID: "none" } },
];
const STANDALONE: readonly SolrRequest[] = [
  { route: "cores" },
  { route: "coreSizes" },
  { route: "coreStatus", name: "types" },
];

type Refused = readonly [string, SolrRequest, { readonly user?: string; readonly password?: string }?];
const REFUSED: readonly Refused[] = [
  ["a collection that is not there", { route: "select", name: "nope", body: '{"query":"*:*"}' }],
  ["a query that does not parse", { route: "select", name: "types", body: '{"query":"title:("}' }],
  ["a field that is not there", { route: "select", name: "types", body: '{"query":"nope:1"}' }],
  ["a member the server does not know", { route: "select", name: "types", body: '{"query":"*:*","nope":1}' }],
  ["a document without its key", { route: "update", name: "types", body: '[{"title":"no key","id":null}]' }],
  ["a value of another type", { route: "update", name: "types", body: '[{"id":"x","n_i":"many"}]' }],
];
const REFUSED_STANDALONE: readonly Refused[] = [
  ["a request of a SolrCloud", { route: "collections" }],
  ["a wrong password", { route: "system" }, { user: "admin", password: "wrong" }],
  ["a user without the right to read", { route: "select", name: "types", body: "{}" }, { user: "nobody" }],
  ["a user without the right to list", { route: "cores" }, { user: "writer" }],
];

/** What the address of a container is replaced with, one of those kept for documents. */
const plain = (text: string): string =>
  text.replaceAll(/\b172\.\d+\.\d+\.\d+\b/g, "192.0.2.1").replaceAll(/("host":")[0-9a-f]{12}"/g, '$1solr-host"');

async function answered(server: Server, request: SolrRequest, as: Refused[2] = {}): Promise<object> {
  const { path, params } = targetOf(request, 30_000);
  const { route, name, body } = request;
  const { method } = routeOf(route satisfies RouteName);
  const response = await ask(server, `${path}?${params}`, {
    ...as,
    ...(method === "POST" ? { body: body ?? "" } : {}),
  });
  return {
    route,
    ...(name === undefined ? {} : { name }),
    ...(body === undefined ? {} : { request: body }),
    status: response.status,
    type: response.headers.get("content-type"),
    body: plain(await response.text()),
  };
}

export async function capture(server: Server): Promise<void> {
  const { version, mode } = server;
  const answers: object[] = [];
  for (const request of [...COMMON, ...(mode === "cloud" ? CLOUD : STANDALONE)]) {
    // oxlint-disable-next-line no-await-in-loop -- one request at a time, in the order of the file.
    answers.push(await answered(server, request));
  }
  const refusals: Record<string, object> = {};
  for (const [what, request, as] of [...REFUSED, ...(mode === "cloud" ? [] : REFUSED_STANDALONE)]) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    refusals[what] = await answered(server, request, as);
  }
  const directory = join(import.meta.dir, "..", "fixtures", `solr-${version}`);
  mkdirSync(directory, { recursive: true });
  const write = (name: string, content: object) =>
    writeFileSync(join(directory, `${mode}-${name}.json`), `${JSON.stringify(content, null, 2)}\n`);
  write("answers", answers);
  write("refusals", refusals);
}
