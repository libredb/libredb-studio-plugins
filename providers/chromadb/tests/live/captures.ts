/**
 * The fixtures the tests replay: what each release answered to the requests of the package, as it wrote them, since a
 * parse would change a number. The ids the server draws for collections are replaced, so that two captures differ only
 * where the server does.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ask, must, type Server } from "./stack";

const TENANT = "/api/v2/tenants/default_tenant";
const DATABASE = `${TENANT}/databases/default_database`;
/** The first is the id the tests' own answers have. */
const IDS: Readonly<Record<string, string>> = {
  docs: "dc276cbd-89c9-4803-85f7-c327704f5763",
  empty: "00000000-0000-4000-8000-000000000001",
  writes: "00000000-0000-4000-8000-000000000002",
  many: "00000000-0000-4000-8000-000000000003",
  large: "00000000-0000-4000-8000-000000000004",
};
const of = (name: string) => `${DATABASE}/collections/${IDS[name]}`;

/** What the package asks for, each as its method and address with its body as text. */
const REQUESTS: readonly (readonly [string, string?])[] = [
  ["GET /api/v2/version"],
  ["GET /api/v2/healthcheck"],
  [`GET ${TENANT}/databases?limit=1001`],
  [`GET ${DATABASE}`],
  [`GET ${DATABASE}/collections?limit=5001`],
  [`GET ${DATABASE}/collections_count`],
  [`GET ${TENANT}/databases/team/collections_count`],
  [`GET ${DATABASE}/collections/docs`],
  [`GET ${DATABASE}/collections/writes`],
  ...Object.keys(IDS).map((name): [string] => [`GET ${of(name)}/count`]),
  ...Object.keys(IDS).map((name): [string, string] => [
    `POST ${of(name)}/get`,
    '{"include":["metadatas","uris"],"limit":50}',
  ]),
  [`POST ${of("docs")}/get`, '{"include":["documents","metadatas"],"limit":250,"offset":0}'],
  [`POST ${of("docs")}/get`, '{"include":["documents","metadatas","embeddings","uris"],"limit":250,"offset":0}'],
  [`POST ${of("docs")}/get`, '{"include":[],"limit":300,"offset":0}'],
  [
    `POST ${of("docs")}/query`,
    '{"query_embeddings":[[1,0,0]],"include":["documents","metadatas","distances"],"n_results":10}',
  ],
  [
    `POST ${of("docs")}/query`,
    '{"query_embeddings":[[1,0,0],[0,1,0]],"include":["distances","embeddings"],"n_results":2}',
  ],
  [`POST ${of("writes")}/get`, '{"ids":["made"],"include":[],"limit":1}'],
  [`POST ${of("writes")}/add`, '{"ids":["made"],"embeddings":[[1,2]],"metadatas":[{"n":1.10}]}'],
  [`POST ${of("writes")}/update`, '{"ids":["made"],"documents":["one"]}'],
  [`POST ${of("writes")}/upsert`, '{"ids":["made"],"embeddings":[[3,4]]}'],
  [`POST ${of("writes")}/delete`, '{"where":{"none":1}}'],
  [`POST ${of("writes")}/delete`, '{"ids":["made"]}'],
];

/** Requests a server refuses, each by what is wrong with it. */
const REFUSED: readonly (readonly [string, string, string?])[] = [
  ["no such database", `GET ${TENANT}/databases/nope`],
  ["no such collection", `GET ${DATABASE}/collections/nope`],
  ["a collection that is gone", `GET ${DATABASE}/collections/00000000-0000-4000-8000-000000000009/count`],
  ["an empty where", `POST ${of("docs")}/get`, '{"where":{},"include":[],"limit":250,"offset":0}'],
  ["a where of two keys", `POST ${of("docs")}/get`, '{"where":{"a":1,"b":2},"include":[],"limit":250,"offset":0}'],
  ["another dimension", `POST ${of("docs")}/query`, '{"query_embeddings":[[1,2]],"include":[],"n_results":1}'],
  ["another dimension in an add", `POST ${of("docs")}/add`, '{"ids":["x"],"embeddings":[[1,2]]}'],
  ["an operator that is none", `POST ${of("docs")}/get`, '{"where":{"n":{"$near":1}},"include":[],"limit":250}'],
  ["a list of nothing", `POST ${of("docs")}/get`, '{"where":{"n":{"$in":[]}},"include":[],"limit":250}'],
  ["another where_document", `POST ${of("docs")}/get`, '{"where_document":{"$like":"a"},"include":[],"limit":250}'],
  ["a member of include that is none", `POST ${of("docs")}/get`, '{"include":["vectors"],"limit":250}'],
  ["a limit below zero", `POST ${of("docs")}/get`, '{"include":[],"limit":-1}'],
  ["no embedding to search by", `POST ${of("docs")}/query`, '{"include":[],"n_results":1}'],
  ["results that are no number", `POST ${of("docs")}/query`, '{"query_embeddings":[[1,2,3]],"n_results":"many"}'],
  ["fewer embeddings than ids", `POST ${of("docs")}/add`, '{"ids":["x","y"],"embeddings":[[1,2,3]]}'],
  ["ids that are no texts", `POST ${of("docs")}/add`, '{"ids":[1],"embeddings":[[1,2,3]]}'],
  [
    "an object in metadata",
    `POST ${of("docs")}/add`,
    '{"ids":["x"],"embeddings":[[1,2,3]],"metadatas":[{"a":{"b":1}}]}',
  ],
  ["a text that is no JSON", `POST ${of("docs")}/get`, "{"],
  ["a collection's id that is none", `GET ${DATABASE}/collections/nope/count`],
  ["a delete that names nothing", `POST ${of("docs")}/delete`, '{"ids":[]}'],
  ["a collection that is there", `POST ${DATABASE}/collections`, '{"name":"docs"}'],
  ["a name that is too short", `POST ${DATABASE}/collections`, '{"name":"a"}'],
  ["a database that is there", `POST ${TENANT}/databases`, '{"name":"team"}'],
  ["version 1 of the API", "GET /api/v1/version"],
  ["no such path", "GET /api/v2/nope"],
];

/** JSON text with every other character as its escape, so a sign that turns or hides text is seen in the file. */
const inAscii = (json: string): string =>
  json.replace(/[^\x00-\x7f]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`);

export async function capture(server: Server): Promise<void> {
  const listed = (await must(server, `GET ${DATABASE}/collections?limit=5001`)) as { id: string; name: string }[];
  const drawn = new Map(listed.map(({ id, name }) => [id, IDS[name] ?? id]));
  const swap = (text: string, pairs: Iterable<readonly [string, string]>) =>
    [...pairs].reduce((all, [from, to]) => all.replaceAll(from, to), text);
  const back = [...drawn].map(([from, to]) => [to, from] as const);
  const asked = async (target: string, body?: string) => {
    const { status, text } = await ask(server, swap(target, back), body);
    return { target, body, status, text: swap(text, drawn) };
  };
  const answers: object[] = [];
  const refusals: Record<string, object> = {};
  /* oxlint-disable no-await-in-loop -- one request at a time, in the order of the file. */
  for (const [target, body] of REQUESTS) {
    const answer = await asked(target, body);
    if (answer.status > 201) throw new Error(`${server.version} refused ${target} ${body}: ${answer.text}`);
    answers.push(answer);
  }
  for (const [what, target, body] of REFUSED) {
    const refusal = await asked(target, body);
    if (refusal.status < 300) throw new Error(`${server.version} did not refuse ${what}`);
    refusals[what] = refusal;
  }
  /* oxlint-enable no-await-in-loop */
  const directory = join(import.meta.dir, "..", "fixtures", `chromadb-${server.version}`);
  mkdirSync(directory, { recursive: true });
  const write = (name: string, content: object) =>
    writeFileSync(join(directory, name), `${inAscii(JSON.stringify(content, null, 2))}\n`);
  write("answers.json", answers);
  write("refusals.json", refusals);
}
