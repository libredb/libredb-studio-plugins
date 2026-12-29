/** What the live check's servers hold: indexes, the documents of each, and the keys a connection is tried with. */
import { createHmac } from "node:crypto";
import { done, must, type Server } from "./stack";

export const MOVIES = 5_000;
/** What an embedder of another service is set up with. Nothing is sent to it, since its index has no document. */
export const EMBEDDER_VALUE = "value-of-the-embedder-0001";

const GENRES = ["drama", "comedy", "2000", "1990"];

function movies(count: number, from = 0): object[] {
  return Array.from({ length: count }, (_, at) => {
    const id = from + at;
    return { id, title: `River ${id}`, genre: GENRES[(id * 7) % 10 < 4 ? 0 : id % 4], year: 1950 + (id % 70), n: 1 };
  });
}

/** Written as text, since JavaScript would change some of the numbers. */
const TYPES = `[
  {"key": 1, "big": 9007199254740993, "most": 18446744073709551615, "least": -9223372036854775808, "half": 0.1,
   "flag": true, "none": null, "list": [1, 9007199254740993], "deep": {"a": {"b": "x"}}, "text": "Every type",
   "_geo": {"lat": 48.8, "lng": 2.3}},
  {"key": 2, "half": 2, "text": "Another", "unseen": "x"}
]`;

const INDEXES: readonly (readonly [string, string | null, object, unknown])[] = [
  [
    "movies",
    "id",
    {
      filterableAttributes: ["genre", "year", "n", "id"],
      sortableAttributes: ["year", "id"],
      faceting: { sortFacetValuesBy: { genre: "count" } },
    },
    movies(MOVIES),
  ],
  ["types", "key", { filterableAttributes: ["big", "flag"] }, TYPES],
  [
    "nested",
    "a.b",
    {},
    [
      { a: { b: 1, c: 2 }, t: "x" },
      { "a.b": 2, t: "y" },
    ],
  ],
  [
    "vectors",
    "id",
    { embedders: { mine: { source: "userProvided", dimensions: 3 } } },
    [
      { id: 1, t: "near", _vectors: { mine: [1, 0, 0] } },
      { id: 2, t: "far", _vectors: { mine: [0, 1, 0] } },
    ],
  ],
  ["empty", null, {}, undefined],
  [
    "remote",
    "id",
    {
      embedders: {
        other: {
          source: "rest",
          url: `http://127.0.0.1:9/?key=${EMBEDDER_VALUE}`,
          apiKey: EMBEDDER_VALUE,
          headers: { "x-key": EMBEDDER_VALUE },
          dimensions: 3,
          request: { input: "{{text}}", key: EMBEDDER_VALUE },
          response: { data: "{{embedding}}" },
        },
      },
    },
    undefined,
  ],
];

export async function seed(server: Server): Promise<void> {
  for (const [uid, primaryKey, settings, documents] of INDEXES) {
    /* oxlint-disable no-await-in-loop -- one index after the other, as their tasks run. */
    await done(server, "/indexes", { body: { uid, primaryKey } });
    if (Object.keys(settings).length > 0) {
      await done(server, `/indexes/${uid}/settings`, { method: "PATCH", body: settings });
    }
    if (documents !== undefined) await done(server, `/indexes/${uid}/documents`, { body: documents });
    /* oxlint-enable no-await-in-loop */
  }
}

const READS = ["search", "documents.get", "indexes.get", "settings.get", "stats.get", "tasks.get", "version"];
const KEYS: Readonly<Record<string, { readonly actions: readonly string[]; readonly indexes: readonly string[] }>> = {
  reader: { actions: READS, indexes: ["*"] },
  // The version is the whole server's, which a key of one index may not be given.
  ofOne: { actions: READS.filter((action) => action !== "version"), indexes: ["movies"] },
  searcher: { actions: ["search"], indexes: ["movies"] },
  documents: { actions: ["documents.get"], indexes: ["*"] },
  writer: { actions: [...READS, "documents.*", "tasks.cancel"], indexes: ["*"] },
  noLook: { actions: ["search", "documents.*", "tasks.get"], indexes: ["*"] },
  noTasks: { actions: ["search", "documents.*", "indexes.get"], indexes: ["*"] },
  noCancel: { actions: ["documents.*", "indexes.get", "tasks.get"], indexes: ["*"] },
};

const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");

/** A tenant token, signed as an application signs one for its user. */
function tenantToken(uid: string, key: string, searchRules: object, exp: number): string {
  const signed = `${part({ alg: "HS256", typ: "JWT" })}.${part({ apiKeyUid: uid, searchRules, exp })}`;
  return `${signed}.${createHmac("sha256", key).update(signed).digest("base64url")}`;
}

/** Makes the keys, and two tenant tokens of the one that may search: one that holds, and one that has expired. */
export async function makeKeys(server: Server): Promise<Readonly<Record<string, string>>> {
  const keys: Record<string, string> = {};
  for (const [name, { actions, indexes }] of Object.entries(KEYS)) {
    // oxlint-disable-next-line no-await-in-loop -- one key after the other.
    const { uid, key } = await must(server, "/keys", { body: { actions, indexes, expiresAt: null, name } });
    keys[name] = key;
    if (name !== "searcher") continue;
    const now = Math.floor(Date.now() / 1_000);
    keys.tenant = tenantToken(uid, key, { movies: { filter: "genre = comedy" } }, now + 3_600);
    keys.late = tenantToken(uid, key, { movies: {} }, now - 60);
  }
  return keys;
}
