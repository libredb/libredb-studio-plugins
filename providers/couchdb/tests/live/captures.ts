/**
 * The fixtures the tests replay: what each version answered to the requests of the package, as it wrote them, since a
 * parse would change a number. No request here reads a database that holds a password, and what a node says of its
 * machine beside its uptime is left out.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Seeded, SIGNS, signs } from "./seed";
import { ask, type Server, type SignIn } from "./stack";

const design = `${signs}/_design/a%2Fb/_view`;
const NAMES = [SIGNS, "empty", "events", "large", "many", "shop", "types", "writes"];

/** What the package asks for, each as its method and address with its body as text. */
const REQUESTS: readonly (readonly [string, string?])[] = [
  ["GET /_session"],
  ["GET /"],
  ["GET /_up"],
  ["GET /_all_dbs?limit=10001"],
  ["POST /_dbs_info", JSON.stringify({ keys: NAMES })],
  ["POST /_dbs_info", '{"keys":["shop","nope"]}'],
  ["GET /_membership"],
  ["GET /_active_tasks"],
  ["GET /_node/_local/_system"],
  ...["", "/_security", "/_index", "/_design_docs?include_docs=true&limit=1001"].map((path): [string] => [
    `GET /shop${path}`,
  ]),
  ["GET /empty/_index"],
  [`GET ${signs}/_design_docs?include_docs=true&limit=1001`],
  ["POST /shop/_find", '{"selector":{},"limit":50}'],
  ["POST /empty/_find", '{"selector":{},"limit":50}'],
  ["POST /shop/_find", '{"selector":{"type":"order"},"limit":500}'],
  ["POST /shop/_find", '{"selector":{"total":5},"limit":500}'],
  ["POST /types/_find", '{"selector":{},"limit":500}'],
  ["POST /shop/_explain", '{"selector":{"type":"order"}}'],
  ["POST /shop/_design/main/_view/by_type", '{"limit":501}'],
  ["POST /shop/_design/main/_view/by_type", '{"include_docs":true,"limit":501}'],
  ["POST /shop/_design/main/_view/count", '{"limit":501}'],
  ["POST /shop/_design/main/_view/count", '{"group":true,"limit":501}'],
  // The rows behind the borders of parts: null and raw keys, one key and id three times, keys, groups.
  [`POST ${design}/v%2Fw`, '{"reduce":false,"limit":3}'],
  [`POST ${design}/v%2Fw`, '{"reduce":false,"startkey":null,"startkey_docid":"c","limit":3}'],
  [`POST ${design}/v%2Fw`, '{"reduce":false,"startkey":9007199254740992,"startkey_docid":"e","limit":3}'],
  [`POST ${design}/v%2Fw`, '{"reduce":false,"descending":true,"limit":3}'],
  [`POST ${design}/v%2Fw`, '{"reduce":false,"descending":true,"startkey":null,"startkey_docid":"c","limit":3}'],
  [`POST ${design}/v%2Fw`, '{"reduce":false,"key":null,"limit":3}'],
  [`POST ${design}/v%2Fw`, '{"reduce":false,"key":null,"startkey":null,"startkey_docid":"c","limit":3}'],
  [`POST ${design}/v%2Fw`, '{"group":true,"limit":3}'],
  [`POST ${design}/v%2Fw`, '{"group":true,"skip":2,"limit":3}'],
  [`POST ${design}/v%2Fw`, '{"reduce":false,"keys":[null,9007199254740992],"limit":3}'],
  [`POST ${design}/v%2Fw`, '{"reduce":false,"keys":[null,9007199254740992],"skip":2,"limit":3}'],
  [`POST ${design}/id`, '{"limit":3}'],
  [`POST ${design}/id`, '{"startkey":"a","startkey_docid":"a","skip":2,"limit":3}'],
  [`POST ${design}/id`, '{"startkey":"b","startkey_docid":"b","skip":1,"limit":3}'],
  [`POST ${signs}/_all_docs`, '{"keys":["a","zz","c"],"include_docs":true,"limit":501}'],
  [`POST ${signs}/_all_docs`, '{"limit":3}'],
  [`POST ${signs}/_all_docs`, '{"startkey":"b","limit":3}'],
  ["POST /types/_all_docs", '{"include_docs":true,"limit":501}'],
  ["POST /events/_partition/p/_find", '{"selector":{},"limit":500}'],
  ["POST /events/_partition/p/_all_docs", '{"limit":501}'],
  ["POST /events/_partition/p/_design/d/_view/v", '{"limit":501}'],
  ["POST /events/_partition/p/_explain", '{"selector":{}}'],
  ["POST /types/_bulk_get", '{"docs":[{"id":"n2"}]}'],
  ["POST /types/_bulk_get", '{"docs":[{"id":"att"}]}'],
  ["POST /types/_bulk_get", '{"docs":[{"id":"none"}]}'],
  ["POST /writes/_bulk_get", '{"docs":[{"id":"cf"}]}'],
  ["POST /writes/_bulk_get", '{"docs":[{"id":"half"}]}'],
  ["POST /writes/_bulk_get", '{"docs":[{"id":"gone"}]}'],
  ["POST /writes/_bulk_get", '{"docs":[{"id":"gone","rev":"1-aaa"}]}'],
  ["POST /writes/_bulk_get", '{"docs":[{"id":"cf","rev":"1-aaa"}]}'],
  ["POST /writes/_bulk_get", '{"docs":[{"id":"cf","rev":"1-ccc"}]}'],
  ["POST /writes/_bulk_get", '{"docs":[{"id":"cf","rev":"zz"}]}'],
  ["POST /writes/_bulk_docs", '{"docs":[{"_id":"made","n":1.10}]}'],
  ["POST /writes/_bulk_docs", '{"docs":[{"_id":"made","n":2},{"_id":"other"}]}'],
  [
    "POST /writes/_bulk_docs",
    '{"docs":[{"_id":"stub","_attachments":{"a.txt":{"content_type":"text/plain","length":5,"stub":true}}}]}',
  ],
  ["POST /shop/_bulk_docs", '{"docs":[{"_id":"f","forbidden":true}]}'],
];

/** Requests a server refuses, each by what is wrong with it, and who asks. */
const REFUSED: readonly (readonly [string, "admin" | "wrong" | "nobody" | keyof Seeded["users"], string, string?])[] = [
  ["a wrong password", "wrong", "GET /_session"],
  ["a list of the databases for a user", "reader", "GET /_all_dbs?limit=10001"],
  ["the sizes for a user", "reader", "POST /_dbs_info", '{"keys":["shop"]}'],
  ["the node's figures for a user", "reader", "GET /_node/_local/_system"],
  ["the nodes for a user", "reader", "GET /_membership"],
  ["the tasks for a user", "reader", "GET /_active_tasks"],
  ["a list of the databases for nobody", "nobody", "GET /_all_dbs?limit=10001"],
  ["a database for a stranger", "stranger", "GET /shop"],
  ["a query for a stranger", "stranger", "POST /shop/_find", '{"selector":{},"limit":500}'],
  ["a query for nobody", "nobody", "POST /shop/_find", '{"selector":{},"limit":500}'],
  ["a write for a stranger", "stranger", "POST /shop/_bulk_docs", '{"docs":[{}]}'],
  ["no such database", "admin", "POST /nope/_find", '{"selector":{},"limit":500}'],
  ["no such design", "admin", "POST /shop/_design/nope/_view/v", '{"limit":501}'],
  ["no such view", "admin", "POST /shop/_design/main/_view/nope", '{"limit":501}'],
  ["a sort without an index", "admin", "POST /shop/_find", '{"selector":{},"sort":["name"],"limit":500}'],
  ["an operator that is none", "admin", "POST /shop/_find", '{"selector":{"a":{"$foo":1}},"limit":500}'],
  ["no index and no fallback", "admin", "POST /shop/_find", '{"selector":{"zz":1},"allow_fallback":false,"limit":500}'],
  ["documents beside a reduce", "admin", "POST /shop/_design/main/_view/count", '{"include_docs":true,"limit":501}'],
  ["a partition in a database without", "admin", "POST /shop/_partition/p/_find", '{"selector":{},"limit":500}'],
];

/** The text of `system` with the uptime alone. */
const uptimeOf = (text: string): string => JSON.stringify({ uptime: (JSON.parse(text) as { uptime: number }).uptime });

/** JSON text with every other character as its escape, so a sign that turns or hides text is seen in the file. */
const inAscii = (json: string): string =>
  json.replace(/[^\x00-\x7f]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`);

export async function capture(server: Server, { users }: Seeded): Promise<void> {
  const people: Readonly<Record<string, SignIn | null>> = {
    ...{ admin: server.admin, nobody: null, wrong: { user: "admin", password: "wrong" } },
    ...users,
  };
  const answers: object[] = [];
  const refusals: Record<string, object> = {};
  /* oxlint-disable no-await-in-loop -- one request at a time, in the order of the file. */
  for (const [target, body] of REQUESTS) {
    const { status, text } = await ask(server, target, body);
    answers.push({ target, body, status, text: target.endsWith("/_system") ? uptimeOf(text) : text });
  }
  for (const [what, who, target, body] of REFUSED) {
    const { status, text } = await ask(server, target, body, people[who]);
    if (status === 200 || status === 201) throw new Error(`${server.version} did not refuse ${what}`);
    refusals[what] = { target, body, status, text };
  }
  /* oxlint-enable no-await-in-loop */
  const directory = join(import.meta.dir, "..", "fixtures", `couchdb-${server.version}`);
  mkdirSync(directory, { recursive: true });
  const write = (name: string, content: object) =>
    writeFileSync(join(directory, name), `${inAscii(JSON.stringify(content, null, 2))}\n`);
  write("answers.json", answers);
  write("refusals.json", refusals);
}
