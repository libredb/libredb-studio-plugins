/**
 * Writes the fixtures the package's tests replay: a server's answers to the requests of the package's own table, and
 * its refusals, each as the text the server sent. The keys of the run are replaced, and so are the figures of the
 * machine it ran on.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readRequest, type SearchRequest } from "../../src/request";
import { routeOf, targetOf, type TypesenseRequest } from "../../src/routes";
import { bodyOf } from "../../src/search";
import { ask, type Server } from "./stack";

const names = { limit: "10001", exclude_fields: "fields" };

/** The request of a search of the editor for `windows` of its hits. */
function searched(members: object, windows: readonly (readonly [offset: number, limit: number])[]): TypesenseRequest {
  const request = readRequest(JSON.stringify({ search: members })) as SearchRequest;
  const body = bodyOf(
    request,
    windows.map(([offset, limit]) => ({ offset, limit })),
  );
  return { route: "search", name: request.collection, body };
}

const COLLECTIONS = ["a/b c", "auto", "empty", "notes", "orders", "popular", "shop", "types", "vectors"];

const ANSWERED: readonly TypesenseRequest[] = [
  { route: "health" },
  { route: "debug" },
  { route: "collections", params: { limit: "1", exclude_fields: "fields" } },
  { route: "collections", params: names },
  { route: "collections", params: { limit: names.limit } },
  ...[...COLLECTIONS, "all orders", "dangling"].map((name): TypesenseRequest => ({ route: "collection", name })),
  ...["orders", "shop"].flatMap((name): TypesenseRequest[] => [
    { route: "synonyms", name },
    { route: "overrides", name },
  ]),
  { route: "aliases" },
  { route: "synonymSets" },
  { route: "curationSets" },
  { route: "presets" },
  { route: "stopwords" },
  { route: "analyticsRules" },
  { route: "keys" },
  { route: "stats" },
  { route: "metrics" },
  {
    route: "search",
    name: "studio-sign-in-check",
    body: '{"searches":[{"collection":"studio-sign-in-check","q":"*","limit":0,"enable_analytics":false}]}',
  },
  searched({ collection: "types", q: "*" }, [
    [0, 250],
    [249, 250],
    [498, 2],
  ]),
  searched({ collection: "types", q: "every", query_by: "s", limit: 3 }, [[0, 3]]),
  searched({ collection: "types", q: "*", sort_by: "geo(48.9, 2.3):asc", limit: 2 }, [[0, 2]]),
  searched({ collection: "shop", q: "*", limit: 3 }, [[0, 3]]),
  searched({ collection: "vectors", q: "*", vector_query: "v:([0.1, 0.2, 0.3, 0.4], k: 2)", limit: 2 }, [[0, 2]]),
  searched({ collection: "orders", q: "*", facet_by: "region,amount", max_facet_values: 2 }, [[0, 0]]),
  searched({ collection: "orders", q: "nothing", query_by: "name", facet_by: "region" }, [[0, 0]]),
  searched({ collection: "orders", q: "*", limit: 0 }, [[0, 0]]),
];

const REFUSED: readonly (readonly [string, TypesenseRequest, { readonly key?: string }?])[] = [
  ["no key", { route: "debug" }, { key: "" }],
  ["a wrong key", { route: "debug" }, { key: "wrong-key-of-nobody-0000001" }],
  ["a key without the action", { route: "stats" }, { key: "searcher" }],
  ["a key for another collection", searched({ collection: "types", q: "*" }, [[0, 1]]), { key: "ofOne" }],
  ["a collection that is not there", { route: "collection", name: "nope" }],
  ["a search of a collection that is not there", searched({ collection: "nope", q: "*" }, [[0, 1]])],
  ["an address that is not there", { route: "synonyms", name: "orders" }],
  ["a list that is not there", { route: "synonymSets" }],
  ["a field no sort may name", searched({ collection: "orders", q: "*", sort_by: "nope:asc" }, [[0, 1]])],
  ["a filter that does not parse", searched({ collection: "orders", q: "*", filter_by: "n:>" }, [[0, 1]])],
  ["a field that is no facet", searched({ collection: "orders", q: "*", facet_by: "name" }, [[0, 0]])],
  ["a search without its fields", searched({ collection: "orders", q: "order" }, [[0, 1]])],
  ["more hits than one search gives", searched({ collection: "orders", q: "*" }, [[0, 251]])],
];

/** The figures of the machine as the fixtures hold them. */
const MACHINE = {
  system_disk_total_bytes: "500000000000",
  system_disk_used_bytes: "200000000000",
  system_memory_total_bytes: "16000000000",
  system_memory_used_bytes: "8000000000",
  typesense_memory_active_bytes: "90000000",
  typesense_memory_allocated_bytes: "80000000",
};

/** The answer of the server to `request`, with each key of the run in it replaced by its name. */
async function answered(
  server: Server,
  keys: Readonly<Record<string, string>>,
  request: TypesenseRequest,
  key?: string,
): Promise<object> {
  const { path, params } = targetOf(request);
  const { method } = routeOf(request.route);
  const response = await ask(server, params.size === 0 ? path : `${path}?${params}`, {
    method,
    ...(request.body === undefined ? {} : { body: request.body }),
    ...(key === undefined ? {} : { key: keys[key] ?? key }),
  });
  let body = request.route === "metrics" ? JSON.stringify(MACHINE) : await response.text();
  for (const [name, secret] of [...Object.entries(keys), ["admin", server.admin]] as const) {
    body = body.replaceAll(secret, `key-of-${name}`);
  }
  body = body.replaceAll(/"value_prefix":"[^"]*"/g, '"value_prefix":"abcd"');
  return {
    target: `${method} ${path}${params.size === 0 ? "" : `?${params}`}`,
    ...(request.body === undefined ? {} : { request: request.body }),
    status: response.status,
    body,
  };
}

export async function capture(server: Server, keys: Readonly<Record<string, string>>): Promise<void> {
  const answers: object[] = [];
  for (const request of ANSWERED) {
    // oxlint-disable-next-line no-await-in-loop -- one request at a time, in the order of the file.
    answers.push(await answered(server, keys, request));
  }
  const refusals: Record<string, object> = {};
  for (const [what, request, { key } = {}] of REFUSED) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    refusals[what] = await answered(server, keys, request, key);
  }
  const directory = join(import.meta.dir, "..", "fixtures", `typesense-${server.version}`);
  mkdirSync(directory, { recursive: true });
  const write = (name: string, content: object) =>
    writeFileSync(join(directory, `${name}.json`), `${JSON.stringify(content, null, 2)}\n`);
  write("answers", answers);
  write("refusals", refusals);
}
