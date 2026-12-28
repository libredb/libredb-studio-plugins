/**
 * The live check's own checks: the package's built bundle against a real server, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (solr-live.ts writes it) with the bundle's path, the server's version, mode, port and
 * users and how many products it holds. It prints one line for each check, never a password, and exits with 1 when one
 * failed.
 */
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface Input {
  readonly bundle: string;
  readonly version: string;
  readonly mode: "cloud" | "standalone";
  readonly port: number;
  readonly users: Readonly<Record<string, string>>;
  readonly products: number;
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;
const functions = record.functions.solr;
const cloud = input.mode === "cloud";
const kind = cloud ? "collection" : "core";
const readable = ["products", "types"];
/** What is listed; a collection that is closed to this user is listed too. */
const names = cloud ? ["private", ...readable] : readable;

const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
/** Everything the package answered or refused, to look for passwords in. */
const seen: string[] = [];
let failed = 0;
let passed = 0;

const socketEgress = {
  lookup: () => (host: string, options: Loose, callback: Loose) => resolve(host, options, callback),
};
const context = () => ({
  deadline: Date.now() + 60_000,
  signal: AbortSignal.timeout(60_000),
  env: { get: () => undefined },
  socketEgress,
});

function connectionOf(user: string | undefined = cloud ? undefined : "admin", password = input.users[user ?? ""]) {
  return { host: "127.0.0.1", port: input.port, ...(user === undefined ? {} : { user, password }) };
}

async function open(connection: object, refuseWrites = false, rest: object = {}): Promise<Loose> {
  const { handle, serverVersion } = await impl.open({
    ...context(),
    engine: "solr",
    connectionId: "live",
    connection,
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: {
      readOnly: false,
      sendsStatements: true,
      allowExternalFileAccess: false,
      refuseWrites,
      managed: false,
      literalSeedFile: false,
    },
    ...rest,
  });
  if (serverVersion !== undefined) equal(serverVersion, input.version);
  return handle;
}

function must(condition: unknown, what: string): void {
  if (condition !== true) throw new Error(what);
}

function equal(actual: unknown, expected: unknown): void {
  const [left, right] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (left !== right) throw new Error(`expected ${right}, got ${left?.slice(0, 600)}`);
}

async function check(name: string, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
    passed += 1;
    console.log(`ok    ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name}: ${(error as Error).message}`);
  }
}

function note<T>(answer: T): T {
  seen.push(JSON.stringify(answer));
  return answer;
}

async function refusal(work: Promise<unknown>): Promise<string> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown as Error,
  );
  if (error === undefined) throw new Error("nothing was refused");
  note([error.message, error.stack, String(error.cause)]);
  return error.message;
}

const tree = async (handle: Loose, request: object) => note(await impl.objects.tree(handle, request, context()));
const panel = async (handle: Loose, name: string) =>
  note(await impl.monitoring.panel(handle, { panel: name }, context()))[name];

interface Read {
  readonly rows: Record<string, unknown>[];
  readonly texts: string[];
  readonly warnings: string[];
}

/** Runs a request and takes every row of its page. */
async function read(handle: Loose, request: object | string, page?: object, runId?: string): Promise<Read> {
  const statement = typeof request === "string" ? request : JSON.stringify(request);
  const answer = await impl.console.execute(handle, { statement, page: page ?? { unlimited: true }, runId }, context());
  const [result] = answer.results;
  const columns: string[] = result.columns.map((column: { name: string }) => column.name);
  const rows: Record<string, unknown>[] = [];
  let end: Loose;
  try {
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- one pull after another, as the host asks.
      const batch = await result.next({ maxRows: 10_000, maxBytes: 1_048_576, measure: () => 100 });
      columns.push(...(batch.newColumns ?? []).map((column: { name: string }) => column.name));
      for (const row of batch.rows) {
        rows.push(
          Object.fromEntries(columns.map((name, at) => [name, row[at]]).filter(([, cell]) => cell !== undefined)),
        );
      }
      done = batch.done;
    }
  } finally {
    end = await result.close();
  }
  const warnings = [...answer.warnings, ...(end?.warnings ?? [])].map((each: { message: string }) => each.message);
  const texts = [...(result.jsonTexts ?? [])].map((each: { text: string }) => each.text);
  if (rows.length < 100) note([rows, warnings]);
  return { rows, texts, warnings };
}

const query = (collection: string, members: object = {}) => ({ query: { collection, ...members } });

let handle: Loose;
await check("the connection opens, and health names the version and the mode", async () => {
  handle = await open(connectionOf());
  const { description } = note(await impl.health(handle, context()));
  equal(description, `Solr ${input.version}, ${cloud ? "SolrCloud" : "standalone"}`);
  equal(note(await impl.testConnection.check(handle, context())).cautions, []);
});
if (handle === undefined) process.exit(1);

await check("the tree lists what is there, under its own kind", async () => {
  const { counts } = await tree(handle, { action: "count", container: [] });
  equal(counts, {
    collection: { count: cloud ? 3 : 0 },
    alias: { count: cloud ? 2 : 0 },
    core: { count: cloud ? 0 : 2 },
  });
  const { objects } = await tree(handle, { action: "list", container: [], kind });
  equal(
    objects.map(({ name }: Loose) => name),
    names,
  );
  const { details } = await tree(handle, { action: "describeMany", container: [], kind });
  equal(
    details.map(({ path }: Loose) => path[0]),
    readable,
  );
});

await check("a description has the key first and the fields only the index holds", async () => {
  const { detail } = await tree(handle, { action: "describe", path: ["types"], kind });
  const column = (name: string) => detail.columns.find((each: { name: string }) => each.name === name);
  equal(detail.columns[0], { name: "id", type: "string", nullable: false, isPrimary: true });
  equal(column("big_l")?.type, "plong");
  equal(column("many_ss")?.type, "strings[]");
  equal(column("hidden")?.projectable, false);
  must(column("__proto__")?.projectable !== false, "__proto__ is not shown as a stored field");
});

await check("every part of a source is there", async () => {
  const ids = async (path: string, of: string) => {
    const { parts } = note(await impl.objects.source(handle, { path: [path], kind: of }, context()));
    must(
      parts.every(({ text }: Loose) => typeof JSON.parse(text) === "object"),
      "a part is not JSON",
    );
    return parts.map(({ id }: Loose) => id);
  };
  equal(await ids("types", kind), ["schema", cloud ? "state" : "status"]);
  if (cloud) {
    equal(await ids("goods", "alias"), ["definition", "schema"]);
    equal(await ids("both", "alias"), ["definition", "schema"]);
  }
});

await check("a click's request and a generated query are taken by the server", async () => {
  equal((await read(handle, functions.solrTable(["products"]))).rows.length, 50);
  // Studio writes the query from the columns of all collections at once.
  const { details } = await tree(handle, { action: "describeMany", container: [], kind });
  const { columns } = details.find(({ path }: Loose) => path[0] === "products");
  const [row = {}] = (await read(handle, functions.solrSelect(["products"], columns))).rows;
  equal(Object.keys(row).toSorted(), ["category_s", "id", "name_s", "price_d", "stock_i"]);
  if (cloud) equal((await read(handle, functions.solrTable(["both"]))).rows.length, 50);
});

await check("a value of every form is the cell it should be", async () => {
  const { rows, texts } = await read(handle, query("types", { query: "id:full", limit: 1 }));
  const [row = {}] = rows;
  equal([row.big_l, row.neg_l], ["9007199254740993", "-9223372036854775808"]);
  equal([row.n_i, row.d_d, row.flag_b, row.blob], [42, 0.1, true, "AAH/"]);
  equal([row.when_dt, row.old_dt], ["2026-12-28T10:11:12.345Z", "-0044-03-15T00:00:00Z"]);
  equal(
    [row.many_ss, row.longs_ls],
    [
      ["b", "a", "b"],
      [1, "9007199254740993"],
    ],
  );
  equal([row.during, Object.getOwnPropertyDescriptor(row, "__proto__")?.value], ["[2026-01 TO 2026-03]", "p"]);
  must(!("hidden" in row), "a field that is not stored was answered");
  equal(texts, ["[1,9007199254740993]"]);
});

await check("children are documents in their cell, with every digit", async () => {
  const { rows, texts } = await read(handle, query("types", { query: "id:parent", fields: "*,[child]", limit: 1 }));
  equal((rows[0]?.chapters as Loose)?.[0].big_l, "9007199254740993");
  must(texts[0]?.includes('"big_l":9007199254740993') === true, "the document's text lost its digits");
});

await check("every page as Studio asks for it, the last to the end, and no document twice", async () => {
  for (const request of [query("products"), query("products", { sort: "price_d desc", fields: ["id", "price_d"] })]) {
    const found = new Set<unknown>();
    let offset = 0;
    for (let more = true; more;) {
      // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
      const { rows } = await read(handle, request, { limit: 501, offset });
      more = rows.length === 501;
      for (const row of rows.slice(0, 500)) found.add(row.id);
      offset += Math.min(rows.length, 500);
    }
    equal([offset, found.size], [input.products, input.products]);
  }
  equal((await read(handle, query("products"))).rows.length, input.products);
});

await check("a limit is one request that says what it leaves out", async () => {
  const { rows, warnings } = await read(handle, query("products", { limit: 3, offset: 2, sort: "id asc" }));
  equal(
    rows.map(({ id }) => id),
    ["p00002", "p00003", "p00004"],
  );
  equal(warnings, ["5,000 documents match, and this shows 3. Leave limit out to page through them."]);
});

await check("highlighting stands beside its document, in one request and page by page", async () => {
  const members = { query: "title:type", fields: ["id", "title"], params: { hl: true, "hl.fl": "title" } };
  for (const each of [members, { ...members, limit: 5 }]) {
    // oxlint-disable-next-line no-await-in-loop -- one form after the other.
    const { rows } = await read(handle, query("types", each));
    equal(rows, [{ id: "full", title: "Every type", "[highlighting]": { title: ["Every <em>type</em>"] } }]);
  }
});

await check("facets are one table", async () => {
  const facet = {
    top: "max(price_d)",
    categories: { type: "terms", field: "category_s", limit: 1, numBuckets: true, facet: { least: "min(stock_i)" } },
    prices: { type: "range", field: "price_d", start: 0, end: 50, gap: 25, other: "after" },
  };
  const { rows } = await read(handle, query("products", { facet }));
  equal(rows[0], { count: input.products });
  equal(
    rows.find((row) => row["[facet]"] === "top"),
    { "[facet]": "top", value: 99.5 },
  );
  equal(
    rows.filter((row) => row["[facet]"] === "categories"),
    [
      { "[facet]": "categories", "[part]": "numBuckets", count: 4 },
      { "[facet]": "categories", count: 1_250, val: "book", least: 0 },
    ],
  );
  const after = { "[facet]": "prices", "[part]": "after", count: 2_500 };
  equal(
    rows.find((row) => row["[part]"] === "after"),
    after,
  );
  if (!cloud) return;
  // A SolrCloud adds the answers of its shards up, and cannot where a facet has the name of their count.
  const named = query("products", { facet: { count: { type: "terms", field: "category_s" } } });
  equal(
    await refusal(read(handle, named)),
    "The server failed inside its own code on this request, and gave no reason to act on.",
  );
});

await check("both panels answer", async () => {
  const overview = await panel(handle, "overview");
  equal([overview.version, overview.tableCount], [input.version, names.length]);
  must(overview.databaseSizeBytes > 10_000, `the size is ${overview.databaseSize}`);
  equal(
    overview.metrics.map(({ id }: Loose) => id),
    [...(cloud ? ["collections", "aliases", "live-nodes"] : ["cores"]), "heap-used", "heap-max"],
  );
  const tables = await panel(handle, "tables");
  equal(
    tables.map(({ tableName }: Loose) => tableName),
    readable,
  );
  const products = tables.find(({ tableName }: Loose) => tableName === "products");
  equal(products.rowCount, input.products);
  must(products.totalSizeBytes > 10_000, `the size of products is ${products.totalSize}`);
});

/** The ids another client finds with the same members, as the server answers them without the package. */
async function foundElsewhere(members: object): Promise<string[]> {
  const authorization = `Basic ${btoa(`admin:${input.users.admin}`)}`;
  const response = await fetch(`http://127.0.0.1:${input.port}/solr/products/select`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cloud ? {} : { authorization }) },
    body: JSON.stringify({ query: "*:*", ...members }),
  });
  const { response: found } = (await response.json()) as { response: { docs: { id: string }[] } };
  return found.docs.map(({ id }) => id).toSorted();
}

/** Writes documents of both shards again as they are, so every shard begins with empty caches. */
async function freshCaches(): Promise<void> {
  const fields = ["id", "name_s", "category_s", "price_d", "stock_i"];
  const { rows } = await read(handle, query("products", { fields, sort: "id asc", limit: 40 }));
  await read(handle, { add: { collection: "products", docs: rows, commit: true } });
}

await check("a collapse finds one document of each group, and leaves the same for another client", async () => {
  const members = { filter: ["{!collapse field=stock_i}"], fields: ["id"], sort: "id asc" };
  // A SolrCloud collapses each of the two shards by itself.
  const groups = cloud ? 14 : 7;
  for (const paged of [{ limit: 50 }, {}]) {
    /* oxlint-disable no-await-in-loop -- one form after the other, each on caches of its own. */
    await freshCaches();
    const { rows, warnings } = await read(handle, query("products", { ...members, ...paged }));
    const ids = rows.map(({ id }) => id as string).toSorted();
    equal([ids.length, warnings], [groups, []]);
    equal(await foundElsewhere({ ...members, limit: 50 }), ids);
    /* oxlint-enable no-await-in-loop */
  }
});

/** A search that keeps the server busy for seconds: the distance of each name to many texts, none asked before. */
const slow = (salt: string) => {
  const each = (_: unknown, at: number) =>
    `strdist(name_s,"${salt}${at}bbbbbbbbbbccccccccccddddddddddaaaaaaaaaa",edit)`;
  return query("products", {
    query: `{!func}sum(${Array.from({ length: 600 }, each).join(",")})`,
    fields: "id",
    limit: 1,
  });
};

await check("a cancel ends its run at once", async () => {
  const started = performance.now();
  const ended = refusal(read(handle, slow(`${runtime}-cancel`), undefined, "live-run"));
  await new Promise((done) => setTimeout(done, 500));
  equal(await impl.console.cancel(handle, { runId: "live-run" }, context()), { cancelled: true });
  must((await ended).startsWith("The request was cancelled."), await ended);
  // The whole search takes three seconds.
  const ms = performance.now() - started;
  must(ms < 2_000, `the run took ${Math.round(ms)} ms to end`);
  equal(await impl.console.cancel(handle, { runId: "live-run" }, context()), { cancelled: false });
});

await check("a search past the statement timeout answers what it found, and says that it is partial", async () => {
  const short = await open(connectionOf(), false, { statementTimeoutMs: 700 });
  const { warnings } = await read(short, slow(`${runtime}-late`));
  equal(warnings, [
    "The answer is partial: the server stopped the search at its time limit, or a shard did not answer.",
  ]);
  await impl.close(short, context());
});

const count = async (search = "*:*") =>
  (await read(handle, query("types", { query: search, limit: 100, fields: "id" }))).rows.length;

await check("a write is seen after its commit, and a refused one says what may be there", async () => {
  const add = (docs: string, rest = "") => `{"add":{"collection":"types","docs":${docs}${rest}}}`;
  const waits = await read(handle, add('[{"id":"live","big_l":9007199254740995}]'));
  equal(waits.rows, [{ Result: "Accepted", Documents: 1 }]);
  must(waits.warnings[0]?.startsWith("Accepted, and not seen by a search") === true, String(waits.warnings));
  await read(handle, { commit: { collection: "types" } });
  equal((await read(handle, query("types", { query: "id:live", limit: 1 }))).rows[0]?.big_l, "9007199254740995");
  const refused = await refusal(read(handle, add('[{"id":"live-2"},{"id":"live-3","n_i":"many"}]', ',"commit":true')));
  must(refused.endsWith("The documents before the refused one may have been added."), refused);
  await read(handle, { delete: { collection: "types", ids: ["live", "live-2"], commit: true } });
  equal(await count("id:live*"), 0);
  await read(handle, add('[{"id":"live-4"}]', ',"commit":true'));
  equal((await read(handle, { delete: { collection: "types", query: "id:live-4", commit: true } })).rows, [
    { Result: "Accepted" },
  ]);
  equal(await count("id:live*"), 0);
});

/** Requests the package does not send on a read-only connection. */
const REFUSED: readonly (object | string)[] = [
  { add: { collection: "types", docs: [{ id: "sly" }], commit: true } },
  { delete: { collection: "types", ids: ["full"], commit: true } },
  { delete: { collection: "types", query: "*:*", commit: true } },
  { commit: { collection: "types" } },
  query("types", { params: { "hl.qt": "/select" } }),
  query("types", { params: { "hl.other": "x" } }),
  query("types", { params: { qt: "/select" } }),
  query("types", { queries: { other: "*:*" } }),
  query("types", { query: "{!join from=id to=id fromIndex=products solrUrl=x}*:*" }),
  '{"query":{"collection":"types"},"delete":{"collection":"types","query":"*:*"}}',
  '{"query":{"collection":"types/other"}}',
];
await check(`none of ${REFUSED.length} requests is sent on a read-only connection`, async () => {
  const before = await count();
  const readOnly = await open(connectionOf(), true);
  for (const text of REFUSED) {
    // oxlint-disable-next-line no-await-in-loop -- one request at a time, so a write names its own.
    const refused = await refusal(read(readOnly, text));
    must(refused.endsWith("Nothing was sent."), refused);
  }
  // Read past a commit, so a write that waits for one would show.
  await read(handle, { commit: { collection: "types" } });
  equal(await count(), before);
  equal((await read(readOnly, functions.solrTable(["types"]))).rows.length > 0, true);
  await impl.close(readOnly, context());
});

await check("a collection that is not there and a query that does not parse are refused in few words", async () => {
  const nope = await refusal(read(handle, functions.solrTable(["nope"])));
  must(nope.includes("no collection, alias or core named nope"), nope);
  const syntax = await refusal(read(handle, query("types", { query: "title:(", limit: 1 })));
  must(syntax.length < 400 && !syntax.includes("java."), syntax);
});

if (cloud) {
  await check("a closed collection is refused by itself, to a user as to nobody", async () => {
    const none = await refusal(read(handle, functions.solrTable(["private"])));
    must(none.startsWith("The server asks for a user name and a password."), none);
    const reader = await open(connectionOf("reader"));
    const refused = await refusal(read(reader, functions.solrTable(["private"])));
    must(refused.includes("may not search this collection"), refused);
    const { details } = await tree(reader, { action: "describeMany", container: [], kind });
    equal(
      details.map(({ path }: Loose) => path[0]),
      readable,
    );
    await impl.close(reader, context());
    const admin = await open(connectionOf("admin"));
    equal((await read(admin, functions.solrTable(["private"]))).rows, []);
    await impl.close(admin, context());
  });
}

if (!cloud) {
  await check("a wrong password and none are refused, and neither is a network failure", async () => {
    const wrong = await refusal(open(connectionOf("admin", "wrong-password")));
    must(wrong.startsWith("The server refused the sign-in."), wrong);
    const none = await refusal(open({ host: "127.0.0.1", port: input.port }));
    must(none.startsWith("The server asks for a user name and a password."), none);
  });
  await check("a reader who may list cores alone is shown them, and may not write", async () => {
    const reader = await open(connectionOf("reader"));
    const { details } = await tree(reader, { action: "describeMany", container: [], kind });
    equal(
      details.map(({ path }: Loose) => path[0]),
      ["products", "types"],
    );
    equal((await read(reader, functions.solrTable(["types"]))).rows.length >= 3, true);
    const write = await refusal(read(reader, { commit: { collection: "types" } }));
    must(write.includes("may not change documents"), write);
    await impl.close(reader, context());
  });
  await check("a user who may not list opens, is told so, and reads by name", async () => {
    const writer = await open(connectionOf("writer"));
    const { cautions } = note(await impl.testConnection.check(writer, context()));
    equal(
      cautions.map(({ id }: Loose) => id),
      ["not-listed"],
    );
    equal((await read(writer, functions.solrTable(["types"]))).rows.length >= 3, true);
    await impl.close(writer, context());
  });
}

await check(`no password in anything that was answered or refused (${seen.length} answers)`, async () => {
  const everything = seen.join("\n");
  const forms = Object.entries(input.users).flatMap(([user, password]) => [password, btoa(`${user}:${password}`)]);
  equal(forms.filter((form) => everything.includes(form)).length, 0);
});

await impl.close(handle, context());
console.log(`Solr ${input.version} ${input.mode} on ${runtime}: ${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
