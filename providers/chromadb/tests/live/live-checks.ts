/**
 * The live check's own checks: the package's built bundle against a real server, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (chromadb-live.ts writes it) with the bundle's path, the server's release and port,
 * the gateway in front of it and what it was filled with. It prints one line for each check, never a secret, and exits
 * with 1 when one failed.
 */
import { createHash } from "node:crypto";
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface Input {
  readonly bundle: string;
  readonly version: string;
  readonly port: number;
  readonly gateway: { readonly port: number; readonly key: string; readonly user: string; readonly password: string };
  readonly many: number;
  readonly large: number;
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;
const functions = record.functions.chromadb;
/** What the newest release has and the first one has not: lists in metadata, `$regex`, a count of what was deleted. */
const newest = input.version !== "1.0.0";

const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
/** Everything the package answered or refused, to look for credentials in. */
const seen: string[] = [];
let failed = 0;
let passed = 0;

const socketEgress = {
  lookup: () => (host: string, options: Loose, callback: Loose) => resolve(host, options, callback),
};
const context = () => ({
  deadline: Date.now() + 120_000,
  signal: AbortSignal.timeout(120_000),
  env: { get: () => undefined },
  socketEgress,
});

async function open(connection: object = {}, refuseWrites = false): Promise<Loose> {
  const { handle } = await impl.open({
    ...context(),
    engine: "chromadb",
    connectionId: "live",
    connection: { host: "127.0.0.1", port: input.port, ...connection },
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
  });
  return handle;
}

function must(condition: unknown, what: string): void {
  if (condition !== true) throw new Error(what);
}

function equal(actual: unknown, expected: unknown): void {
  const [left, right] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (left !== right) throw new Error(`expected ${right?.slice(0, 600)}, got ${left?.slice(0, 600)}`);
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

interface Read {
  readonly names: string[];
  readonly rows: Record<string, unknown>[];
  readonly texts: string[];
  readonly warnings: string[];
}

/** Runs a text and takes its rows, with `between` before each pull but the first. */
async function read(
  handle: Loose,
  statement: string,
  page: object = { unlimited: true },
  { between = async () => undefined as unknown, runId = undefined as string | undefined } = {},
): Promise<Read> {
  const answer = await impl.console.execute(handle, { statement, page, runId }, context());
  const [result] = answer.results;
  const names: string[] = result.columns.map((column: { name: string }) => column.name);
  const rows: Record<string, unknown>[] = [];
  const measure = (row: unknown[]) => row.reduce<number>((sum, cell) => sum + String(cell).length, 0);
  let end: Loose;
  try {
    for (let done = false, pull = 0; !done; pull += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one pull after another, as the host asks.
      if (pull > 0) await between();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const batch = await result.next({ maxRows: 10_000, maxBytes: 1_048_576, measure });
      names.push(...(batch.newColumns ?? []).map((column: { name: string }) => column.name));
      for (const row of batch.rows) {
        rows.push(
          Object.fromEntries(names.map((name, at) => [name, row[at]]).filter(([, cell]) => cell !== undefined)),
        );
      }
      done = batch.done;
    }
  } finally {
    end = await result.close();
  }
  const warnings = [...answer.warnings, ...(end?.warnings ?? [])].map((each: { message: string }) => each.message);
  const texts = [...(result.jsonTexts ?? [])].map((each: { text: string }) => each.text);
  if (rows.length <= 1_000) note([rows, warnings]);
  return { names, rows, texts, warnings };
}

const text = (operation: string, members: object): string => JSON.stringify({ [operation]: members });
const PAGE = { limit: 501, offset: 0 };
const panel = async (handle: Loose, name: string) =>
  note(await impl.monitoring.panel(handle, { panel: name }, context()))[name];

const TENANT = "/api/v2/tenants/default_tenant";
const MAIN = `${TENANT}/databases/default_database`;

/** One request of the check itself, to look at what the package left behind. */
async function ask(method: string, path: string, body?: unknown): Promise<Loose> {
  const response = await fetch(`http://127.0.0.1:${input.port}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const said = await response.text();
  if (!response.ok) throw new Error(`the check's own ${method} ${path} answered ${response.status}: ${said}`);
  return said === "" ? undefined : JSON.parse(said);
}

/** A new collection of the check's own, and the path of its records. */
async function fresh(name: string): Promise<string> {
  const { id } = await ask("POST", `${MAIN}/collections`, { name: `${name}-${runtime.split(" ")[0]}` });
  return `${MAIN}/collections/${id}`;
}
const nameOf = (name: string) => `${name}-${runtime.split(" ")[0]}`;
const drop = (name: string) => ask("DELETE", `${MAIN}/collections/${nameOf(name)}`);

/** Every collection of every database with all of its records, as one digest. */
async function everything(): Promise<string> {
  const hash = createHash("sha256");
  const include = ["documents", "metadatas", "embeddings", "uris"];
  /* oxlint-disable no-await-in-loop -- one collection after the other, in one order. */
  for (const { name: database } of await ask("GET", `${TENANT}/databases`)) {
    const path = `${TENANT}/databases/${database}/collections`;
    const collections = (await ask("GET", path)) as { id: string; name: string }[];
    for (const { id, name } of collections.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const count = await ask("GET", `${path}/${id}/count`);
      hash.update(`${database} ${name} ${count}`);
      for (let offset = 0; offset < count; offset += name === "large" ? 40 : 1_000) {
        const part = { include, offset, limit: name === "large" ? 40 : 1_000 };
        const { ids, documents, metadatas, embeddings, uris } = await ask("POST", `${path}/${id}/get`, part);
        // The keys of one record come in changing order.
        const sorted = metadatas.map((each: object | null) => each && Object.entries(each).sort());
        hash.update(JSON.stringify([ids, documents, sorted, embeddings, uris]));
      }
    }
  }
  /* oxlint-enable no-await-in-loop */
  return hash.digest("hex");
}

const REFUSED = "The server refused the API key or the password.";
const NOT_HELD =
  "This page can no longer be continued, because the connection was opened again or other results took its place. Run the statement again.";
const NO_CONDITION = "delete needs ids, or a where or where_document that names a condition. Nothing was sent.";
const CLOSED = "The connection was closed before the request was sent.";

let handle: Loose;
await check("a connection with nothing but the address opens", async () => {
  handle = await open();
});
if (handle === undefined) process.exit(1);

async function treeChecks(): Promise<void> {
  await check("the tree holds the databases of the tenant and their collections, counted and by name", async () => {
    const { containers } = await tree(handle, { action: "containers" });
    equal(
      containers.map(({ name }: Loose) => name),
      ["default_database", "team"],
    );
    const { counts } = await tree(handle, { action: "count", container: ["default_database"] });
    equal(counts, { collection: { count: 5 } });
    const { objects } = await tree(handle, { action: "list", container: ["default_database"], kind: "collection" });
    equal(
      objects.map(({ name }: Loose) => name),
      ["docs", "empty", "large", "many", "writes"],
    );
  });
  await check("each collection is described, shown with its source and read by a click", async () => {
    const container = ["default_database"];
    const { objects } = await tree(handle, { action: "list", container, kind: "collection" });
    for (const { path, kind } of objects) {
      /* oxlint-disable no-await-in-loop -- one object after the other, so a failure names its own. */
      const { parts } = note(await impl.objects.source(handle, { path, kind }, context()));
      equal(
        parts.map(({ id }: Loose) => id),
        ["collection", "configuration", ...(newest ? ["schema"] : []), "sampled"],
      );
      const { detail } = await tree(handle, { action: "describe", path, kind });
      must(detail.columns[0].name === "id" && detail.columns[1].name === "document", `the columns of ${path}`);
      await read(handle, functions.chromadbTable(path), { limit: 20, offset: 0 });
      // Before its first record, the first release answers a read with embeddings with an error.
      if (newest || path[1] !== "empty") await read(handle, functions.chromadbSelect(path), { limit: 20, offset: 0 });
      /* oxlint-enable no-await-in-loop */
    }
    const { details } = await tree(handle, { action: "describeMany", container, kind: "collection" });
    equal(details.length, 5);
  });
  await check("a collection's columns are its records' own and the sampled keys, with the types seen", async () => {
    const { detail } = await tree(handle, {
      action: "describe",
      path: ["default_database", "docs"],
      kind: "collection",
    });
    equal(
      detail.columns.map(({ name, type }: Loose) => `${name} ${type}`),
      [
        ...["id string", "document string", "uri string", "embedding float32[3]"],
        ...["big number", "f number", "lang string"],
        ...(newest ? ["longs array"] : []),
        ...["metadata.id string", "n number", "neg number", "ok boolean"],
        ...(newest ? ["tags array"] : []),
      ],
    );
  });
  await check("health, both panels and the cautions answer", async () => {
    equal(note(await impl.health(handle, context())).description, "Chroma 1.x");
    const overview = await panel(handle, "overview");
    equal([overview.version, overview.tableCount, overview.metrics[0].value], ["1.x", 6, 2]);
    const tables = await panel(handle, "tables");
    equal(
      tables.map(({ schemaName, tableName, rowCount }: Loose) => `${schemaName} ${tableName} ${rowCount}`),
      [
        ...["default_database docs 3", "default_database empty 0", `default_database large ${input.large}`],
        ...[`default_database many ${input.many}`, "default_database writes 0", "team notes 1"],
      ],
    );
    equal(note(await impl.testConnection.check(handle, context())).cautions, []);
  });
}

/** Long enough that an answer would be searched for it, and the secret of nothing. */
const WRONG = "wrong-".repeat(4);

async function connectionChecks(): Promise<void> {
  const { port, key, user, password } = input.gateway;
  const containers = async (connection: object) => {
    const opened = await open(connection);
    const { containers: found } = await tree(opened, { action: "containers" });
    const { cautions } = note(await impl.testConnection.check(opened, context()));
    await impl.close(opened, context());
    return [found.map(({ name }: Loose) => name).join(), cautions.map(({ id }: Loose) => id).join()];
  };
  await check("a database and a tenant of the connection's own", async () => {
    equal(await containers({ database: "team" }), ["team", ""]);
    equal(await containers({ tenant: "other-tenant" }), ["elsewhere", ""]);
    equal(await containers({ database: "nope" }), ["nope", "database-not-found"]);
    equal(await containers({ tenant: "nope" }), ["", "no-databases"]);
  });
  await check("a gateway lets the key and the Basic form through, and refuses every other", async () => {
    equal(await containers({ port, password: key }), ["default_database,team", ""]);
    equal(await containers({ port, user, password }), ["default_database,team", ""]);
    equal(await refusal(open({ port })), "The server asks for an API key or a password.");
    equal(await refusal(open({ port, user, password: WRONG })), REFUSED);
    const forbidden = await refusal(open({ port, password: WRONG }));
    must(forbidden.startsWith("This sign-in may not read the server's version"), forbidden);
  });
}

async function readChecks(): Promise<void> {
  await check("a value of every form is the cell it should be", async () => {
    const all = { collection: "docs", include: ["documents", "metadatas", "embeddings", "uris"] };
    const { names, rows, texts } = await read(handle, text("get", all));
    equal(names, [
      ...["id", "document", "uri", "embedding", "big", "f", "lang"],
      ...(newest ? ["longs"] : []),
      ...["metadata.id", "n", "neg", "ok"],
      ...(newest ? ["tags"] : []),
    ]);
    const [a, b, c] = rows as [Loose, Loose, Loose];
    equal(
      [a.id, a.document, a.uri, a.embedding, a.n, a.f, a.ok],
      ["a", "red apple", "file:///a", [1, 0, 0], 1, 1.1, true],
    );
    equal([a.big, a.neg, a["metadata.id"]], ["9007199254740993", "-9223372036854775808", "mine"]);
    equal([b.id, b.n, b.big ?? "absent", b.uri], ["b/2", 2.5, "absent", null]);
    equal([c.id, c.document, Object.keys(c).length], ["\u00fc \u202e", null, 4]);
    if (newest) equal([b.tags, b.longs, texts], [["a", "b"], [1, "9007199254740993"], ["[1,9007199254740993]"]]);
  });
  await check("every page as Studio asks for it, the last to the end, and no row twice", async () => {
    const found: unknown[] = [];
    let offset = 0;
    for (let more = true; more; offset += 500) {
      // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
      const { rows } = await read(handle, text("get", { collection: "many" }), { limit: 501, offset });
      more = rows.length === 501;
      found.push(...rows.slice(0, 500).map(({ id }) => id));
    }
    equal(
      found,
      Array.from({ length: input.many }, (_, n) => `k${n}`),
    );
  });
  await check("300 ids are answered where as many are asked for, and fewer only at the end", async () => {
    const { id } = await ask("GET", `${MAIN}/collections/many`);
    for (const [offset, count] of [
      [0, 300],
      [input.many - 299, 299],
      [input.many, 0],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one request after the other.
      const { ids } = await ask("POST", `${MAIN}/collections/${id}/get`, { include: [], limit: 300, offset });
      equal(ids.length, count);
    }
  });
  await check("a filter, a limit and an offset over parts and pages", async () => {
    const even = await read(handle, text("get", { collection: "many", where: { even: true } }));
    equal([even.rows.length, even.rows.at(-1)?.id], [input.many / 2, `k${input.many - 2}`]);
    const some = text("get", { collection: "many", where: { n: { $gte: 1_000 } }, limit: 600, offset: 300 });
    const { rows } = await read(handle, some);
    equal([rows.length, rows[0]?.id, rows.at(-1)?.id], [600, "k1300", "k1899"]);
    const ids = await read(handle, text("get", { collection: "docs", ids: ["b/2", "zz"], include: [] }));
    equal(ids.rows, [{ id: "b/2" }]);
    const found = await read(handle, text("get", { collection: "docs", where_document: { $contains: "pear" } }));
    equal(found.rows.length, 1);
  });
  await check("records whose first part is larger than one answer may be are all read", async () => {
    const { rows } = await read(handle, text("get", { collection: "large" }));
    equal([rows.length, new Set(rows.map(({ id }) => id)).size], [input.large, input.large]);
  });
  await check("a search answers the nearest first, for each embedding, and a count the number", async () => {
    const one = await read(handle, text("query", { collection: "docs", query_embeddings: [[1, 0, 0]] }));
    equal([one.rows.length, one.rows[0]?.id, one.rows[0]?.distance], [3, "a", 0]);
    equal(one.names.slice(0, 3), ["id", "distance", "document"]);
    const two = {
      collection: "docs",
      query_embeddings: [
        [1, 0, 0],
        [0, 1, 0],
      ],
      n_results: 1,
      include: ["distances"],
    };
    equal((await read(handle, text("query", two))).rows, [
      { query: 1, id: "a", distance: 0 },
      { query: 2, id: "b/2", distance: 0 },
    ]);
    const path = `${MAIN}/collections/empty`;
    const unused = await ask("GET", path);
    equal((await read(handle, text("query", { collection: "empty", query_embeddings: [[1]] }))).rows, []);
    equal([(await ask("GET", path)).dimension, unused.dimension], [null, null]);
    const embedding = Array.from({ length: 64 }, () => 0.5);
    const most = { collection: "many", query_embeddings: [embedding], n_results: 10_000 };
    const { rows } = await read(handle, text("query", most));
    must(rows.length > input.many * 0.95 && rows.length <= input.many, `${rows.length} rows`);
    equal((await read(handle, text("count", { collection: "many" }))).rows, [{ count: input.many }]);
    equal((await read(handle, text("count", { database: "team", collection: "notes" }))).rows, [{ count: 1 }]);
  });
  await check("what the server refuses is told in its words, and what is not there by its name", async () => {
    const said = async (operation: string, members: object) => refusal(read(handle, text(operation, members)));
    equal(
      await said("count", { collection: "nope" }),
      'The database "default_database" has no collection named "nope".',
    );
    equal(await said("get", { collection: "docs", where: {} }), "Invalid where clause.");
    must((await said("query", { collection: "docs", query_embeddings: [[1, 2]] })).includes("dimension"), "dimension");
    equal(await refusal(read(handle, text("get", { collection: "docs" }), { limit: 5, offset: 5 })), NOT_HELD);
  });
  await check("a cancel ends its run", async () => {
    const run = refusal(read(handle, text("get", { collection: "large" }), undefined, { runId: "one" }));
    await new Promise((later) => setTimeout(later, 5));
    equal(await impl.console.cancel(handle, { runId: "one" }, context()), { cancelled: true });
    equal(await run, "The request was cancelled.");
  });
}

/** Reads a collection part by part while records before the place are deleted, and others are added. */
async function followChecks(): Promise<void> {
  await check("a read beside deletions and additions leaves out no record that stays", async () => {
    const records = await fresh("follow");
    const count = 3_000;
    const ids = (from: number, to: number, prefix = "r") =>
      Array.from({ length: to - from }, (_, at) => `${prefix}${from + at}`);
    const add = (names: string[]) => ask("POST", `${records}/add`, { ids: names, embeddings: names.map(() => [1, 2]) });
    for (let from = 0; from < count; from += 1_000) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so the records stand in this order.
      await add(ids(from, from + 1_000));
    }
    // Three of ten records go, from the first on, about as fast as the read goes on; each batch is followed by new ones.
    const gone = (id: string) => Number(id.slice(1)) % 10 < 3;
    const going = ids(0, count).filter(gone);
    let batch = 0;
    const statement = text("get", { collection: nameOf("follow"), include: [] });
    const { rows } = await read(handle, statement, undefined, {
      async between() {
        const names = going.splice(0, 60);
        if (names.length === 0) return;
        batch += 1;
        await ask("POST", `${records}/delete`, { ids: names });
        await add(ids(batch * 10, batch * 10 + 10, "new"));
      },
    });
    must(batch > 5, "the writer was not beside the read");
    const found = rows.map(({ id }) => String(id));
    equal(
      found.filter((id) => id.startsWith("r") && !gone(id)),
      ids(0, count).filter((id) => !gone(id)),
    );
    equal(new Set(found).size, found.length);
    await drop("follow");
  });
  await check("records that were read and are added again hide none of the others from the next page", async () => {
    const records = await fresh("again");
    const ids = Array.from({ length: 1_000 }, (_, at) => `r${at}`);
    const add = (names: string[]) => ask("POST", `${records}/add`, { ids: names, embeddings: names.map(() => [1, 2]) });
    await add(ids);
    const statement = text("get", { collection: nameOf("again"), include: [] });
    const first = await read(handle, statement, { limit: 501, offset: 0 });
    const again = ids.slice(0, 250);
    await ask("POST", `${records}/delete`, { ids: again });
    await add(again);
    const { rows } = await read(handle, statement, { limit: 501, offset: 500 });
    const found = new Set([...first.rows, ...rows].map(({ id }) => id));
    equal(
      ids.filter((id) => !found.has(id)),
      [],
    );
    await drop("again");
  });
}

async function writeChecks(): Promise<void> {
  const collection = "writes";
  const run = (operation: string, members: object) =>
    read(handle, text(operation, { collection, ...members })).then(({ rows, warnings }) => [rows[0], warnings]);
  const now = async (id: string) => {
    const include = ["documents", "metadatas", "embeddings"];
    return (await read(handle, text("get", { collection, ids: [id], include }))).rows[0];
  };
  await check("records are added, updated, upserted and deleted, and the row says how many", async () => {
    const statement = `{"add": {"collection": "writes", "ids": ["a", "b"], "embeddings": [[1.5, 2], [3, 4]], "metadatas": [{"big": 9007199254740993, "f": 1.10}, null]}}`;
    equal((await read(handle, statement)).rows, [{ ids: 2 }]);
    equal(await now("a"), { id: "a", document: null, embedding: [1.5, 2], big: "9007199254740993", f: 1.1 });
    equal(await run("update", { ids: ["b"], documents: ["two"], embeddings: [null] }), [{ ids: 1 }, []]);
    equal(await now("b"), { id: "b", document: "two", embedding: [3, 4] });
    const upsert = {
      ids: ["b", "c"],
      embeddings: [
        [5, 6],
        [7, 8],
      ],
      documents: ["2", "3"],
    };
    equal(await run("upsert", upsert), [{ ids: 2, there_before: 1 }, []]);
    equal(await now("b"), { id: "b", document: "2", embedding: [5, 6] });
    equal(await run("delete", { ids: ["a", "nope"] }), [{ ids: 2, there_before: 1 }, []]);
    equal(
      await run("delete", { where_document: { $contains: "3" } }),
      newest ? [{ deleted: 1 }, []] : [{ deleted: null }, ["This server does not say how many records it deleted."]],
    );
    equal((await read(handle, text("get", { collection, include: [] }))).rows, [{ id: "b" }]);
  });
  await check("an add of a record that is there, and an update of one that is not, change nothing", async () => {
    const before = await everything();
    const add = await refusal(
      run("add", {
        ids: ["b", "new"],
        embeddings: [
          [1, 1],
          [2, 2],
        ],
      }),
    );
    must(add.startsWith("1 of the 2 ids is in the collection already"), add);
    const update = await refusal(run("update", { ids: ["b", "new"], documents: ["x", "y"] }));
    must(update.startsWith("1 of the 2 ids is not in the collection"), update);
    equal(await everything(), before);
  });
  await check("a delete that names no condition is refused in every form, and changes nothing", async () => {
    const before = await everything();
    for (const members of [
      ...[
        {},
        { where: {} },
        { where_document: {} },
        { where: { $and: [] } },
        { where: { $or: [{ k: 1 }, { $and: [] }] } },
      ],
      ...[{ where: { k: { $nin: [] } } }, { where_document: { $contains: "" } }, { where_document: { $and: [] } }],
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one text at a time, so a failure names its own.
      equal(await refusal(run("delete", { ...members })), NO_CONDITION);
    }
    for (const word of ["%", "a_b", "\0"]) {
      for (const members of [
        { where_document: { $contains: word } },
        { where: { "#document": { $contains: word } } },
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- as above.
        const said = await refusal(run("delete", { ...members }));
        must(said.startsWith("delete takes no %, _ or U+0000 in the text of a document"), said);
      }
    }
    equal(await everything(), before);
  });
  await run("delete", { ids: ["b"] });
}

async function gateChecks(): Promise<void> {
  const filters = { ids: ["a"], where: { lang: "en" }, where_document: { $contains: "red" } };
  const records = { ids: ["a"], embeddings: [[9, 9, 9]], documents: ["x"], metadatas: [{ n: 0 }], uris: ["u"] };
  await check("a read-only connection changes nothing, by any member of any operation, and still reads", async () => {
    const before = await everything();
    const closed = await open({}, true);
    for (const [operation, members] of [
      ...["add", "update", "upsert"].flatMap((name) =>
        Object.entries(records).map(([member, value]) => [
          name,
          { ids: ["a"], embeddings: [[9, 9, 9]], [member]: value },
        ]),
      ),
      ...Object.entries(filters).map(([member, value]) => ["delete", { [member]: value }]),
    ] as [string, object][]) {
      // oxlint-disable-next-line no-await-in-loop -- one text at a time, so a failure names its own.
      const said = await refusal(read(closed, text(operation, { collection: "docs", ...members })));
      must(said.includes("this connection is read-only"), `${operation} was not stopped by the gate: ${said}`);
    }
    equal((await read(closed, text("get", { collection: "docs" }))).rows.length, 3);
    await impl.close(closed, context());
    equal(await everything(), before);
  });
  await check("no member of a read changes a record", async () => {
    const before = await everything();
    const search = { query_embeddings: [[1, 0, 0]] };
    for (const [operation, members] of [
      ...Object.entries(filters).map(([member, value]) => ["get", { [member]: value }]),
      ...[
        ["get", { include: ["uris"], limit: 1, offset: 1 }],
        ["count", {}],
      ],
      ...Object.entries({ ...filters, n_results: 1, include: ["embeddings"] }).map(([member, value]) => [
        "query",
        { ...search, [member]: value },
      ]),
    ] as [string, object][]) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await read(handle, text(operation, { collection: "docs", ...members }));
    }
    equal(await everything(), before);
  });
}

await treeChecks();
await connectionChecks();
await readChecks();
await followChecks();
await writeChecks();
await gateChecks();
await check("the close ends the connection, and what is asked after it is refused", async () => {
  await impl.close(handle, context());
  equal(await refusal(read(handle, text("count", { collection: "docs" }))), CLOSED);
});
await check("no answer, row, warning or error holds a secret", async () => {
  const { key, user, password } = input.gateway;
  const all = seen.join("\n");
  for (const secret of [key, password, btoa(`${user}:${password}`), WRONG]) {
    must(!all.includes(secret), "a secret was shown");
  }
});
console.log(
  `${failed === 0 ? "PASS" : "FAIL"}  Chroma ${input.version} under ${runtime}: ${passed} passed, ${failed} failed`,
);
process.exitCode = failed === 0 ? 0 : 1;
