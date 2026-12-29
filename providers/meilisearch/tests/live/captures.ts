/**
 * Writes the fixtures the package's tests replay: a server's answers to the requests of the package's own table, and
 * its refusals, each as the text the server sent. The keys of the run are replaced.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type MeilisearchRequest, routeOf, targetOf } from "../../src/routes";
import { ask, done, type Server } from "./stack";

const json = JSON.stringify;
const ANSWERED: readonly MeilisearchRequest[] = [
  { route: "health" },
  { route: "version" },
  { route: "indexes", params: { limit: "1" } },
  { route: "indexes", params: { limit: "10001" } },
  { route: "stats" },
  ...["empty", "movies", "nested", "remote", "types", "vectors"].flatMap((index): MeilisearchRequest[] => [
    { route: "index", index },
    { route: "indexStats", index },
    { route: "settings", index },
    { route: "fetch", index, body: json({ limit: 50 }) },
  ]),
  { route: "fetch", index: "types", body: json({ offset: 0, limit: 500 }) },
  { route: "pagination", index: "movies" },
  { route: "faceting", index: "movies" },
  { route: "search", index: "movies", body: json({ q: "river", offset: 0, limit: 3 }) },
  { route: "search", index: "movies", body: json({ facets: ["genre", "year"], filter: "year < 1953", limit: 0 }) },
  {
    route: "search",
    index: "movies",
    body: json({ q: "river", attributesToHighlight: ["title"], showRankingScore: true, offset: 0, limit: 1 }),
  },
  { route: "tasks", params: { limit: "2" } },
  { route: "tasks", params: { types: "settingsUpdate", limit: "20" } },
  { route: "tasks", params: { statuses: "enqueued", limit: "1" } },
  { route: "tasks", params: { statuses: "processing", limit: "1" } },
  { route: "task", task: 0 },
  { route: "deleteIds", index: "types", body: "[404]" },
];

const REFUSED: readonly (readonly [string, MeilisearchRequest, { readonly key?: string }?])[] = [
  ["no key", { route: "version" }, { key: "" }],
  ["a wrong key", { route: "version" }, { key: "wrong-key-of-nobody-0000001" }],
  ["a key without the right", { route: "stats" }, { key: "searcher" }],
  ["a tenant token on another index", { route: "search", index: "types", body: "{}" }, { key: "tenant" }],
  ["an index that is not there", { route: "search", index: "nope", body: "{}" }],
  ["a field no filter may name", { route: "search", index: "movies", body: json({ filter: "title = x" }) }],
  ["a filter that does not parse", { route: "fetch", index: "movies", body: json({ filter: "year >" }) }],
  ["a field no sort may name", { route: "search", index: "movies", body: json({ sort: ["title:asc"] }) }],
  ["a value of another type", { route: "search", index: "movies", body: json({ q: 5 }) }],
  ["a task that is not there", { route: "task", task: 999_999 }],
];

/** The answer of the server to `request`, with each key of the run in it replaced by its name. */
async function answered(
  server: Server,
  keys: Readonly<Record<string, string>>,
  request: MeilisearchRequest,
  key?: string,
): Promise<object> {
  const { path, params } = targetOf(request);
  const { method } = routeOf(request.route);
  const response = await ask(server, params.size === 0 ? path : `${path}?${params}`, {
    method,
    ...(request.body === undefined ? {} : { body: request.body }),
    ...(key === undefined ? {} : { key: keys[key] ?? key }),
  });
  let body = await response.text();
  for (const [name, secret] of [...Object.entries(keys), ["master", server.master]] as const) {
    body = body.replaceAll(secret, `key-of-${name}`);
  }
  return {
    target: `${method} ${path}${params.size === 0 ? "" : `?${params}`}`,
    ...(request.body === undefined ? {} : { request: request.body }),
    status: response.status,
    body,
  };
}

export async function capture(server: Server, keys: Readonly<Record<string, string>>): Promise<void> {
  const answers: object[] = [];
  // A task that failed and one with the settings of an embedder are among the tasks.
  await done(server, "/indexes/types/documents", { body: [{ key: "not an id" }] }).catch(() => undefined);
  for (const request of ANSWERED) {
    // oxlint-disable-next-line no-await-in-loop -- one request at a time, in the order of the file.
    answers.push(await answered(server, keys, request));
  }
  const refusals: Record<string, object> = {};
  for (const [what, request, { key } = {}] of REFUSED) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    refusals[what] = await answered(server, keys, request, key);
  }
  const directory = join(import.meta.dir, "..", "fixtures", `meilisearch-${server.version}`);
  mkdirSync(directory, { recursive: true });
  const write = (name: string, content: object) =>
    writeFileSync(join(directory, `${name}.json`), `${JSON.stringify(content, null, 2)}\n`);
  write("answers", answers);
  write("refusals", refusals);
}
