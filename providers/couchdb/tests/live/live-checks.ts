/**
 * The live check's own checks: the package's built bundle against a real server, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (couchdb-live.ts writes it) with the bundle's path, the server's version, nodes, port
 * and users and what it was filled with. It prints one line for each check, never a password, and exits with 1 when one
 * failed.
 */
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface SignIn {
  readonly user: string;
  readonly password: string;
}

interface Input {
  readonly bundle: string;
  readonly version: string;
  readonly nodes: number;
  readonly port: number;
  readonly admin: SignIn;
  readonly users: Readonly<Record<"reader" | "stranger", SignIn>>;
  /** Whether to make and read a database of 300,000 documents. */
  readonly large?: boolean;
  /** How many nodes of the cluster are stopped. */
  readonly stopped?: number;
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;
const functions = record.functions.couchdb;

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

function connectionOf({ user, password }: SignIn): object {
  return { host: "127.0.0.1", port: input.port, user, password };
}

async function open(connection: object, refuseWrites = false): Promise<Loose> {
  const { handle } = await impl.open({
    ...context(),
    engine: "couchdb",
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
  });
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

interface Read {
  readonly rows: Record<string, unknown>[];
  readonly texts: string[];
  readonly warnings: string[];
}

/** Runs a text and takes its rows, at most `pulls` pulls of 1 MiB. */
async function read(
  handle: Loose,
  statement: string,
  page: object = { unlimited: true },
  { pulls = Number.POSITIVE_INFINITY, runId = undefined as string | undefined } = {},
): Promise<Read> {
  const answer = await impl.console.execute(handle, { statement, page, runId }, context());
  const [result] = answer.results;
  const names: string[] = result.columns.map((column: { name: string }) => column.name);
  const rows: Record<string, unknown>[] = [];
  const measure = (row: unknown[]) => row.reduce<number>((sum, cell) => sum + String(cell).length, 0);
  let end: Loose;
  try {
    for (let done = false, pull = 0; !done && pull < pulls; pull += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one pull after another, as the host asks.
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
  return { rows, texts, warnings };
}

const text = (operation: string, members: object): string => JSON.stringify({ [operation]: members });
const PAGE = { limit: 501, offset: 0 };
const panel = async (handle: Loose, name: string) =>
  note(await impl.monitoring.panel(handle, { panel: name }, context()))[name];

/** One request of the check itself, to look at what the package left behind. */
async function ask(method: string, path: string, body?: unknown): Promise<Loose> {
  const { user, password } = input.admin;
  const response = await fetch(`http://127.0.0.1:${input.port}${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: `Basic ${btoa(`${user}:${password}`)}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return response.json();
}

/** The number of changes of every database, CouchDB's own included, as the node asked knows it. */
async function changesNow(): Promise<string> {
  const names = (await ask("GET", "/_all_dbs")) as string[];
  const counted = names
    // This one is written by the server itself, whenever any other database changes.
    .filter((name) => name !== "_global_changes")
    .map(async (name) => {
      const { update_seq: sequence, doc_count: count } = await ask("GET", `/${encodeURIComponent(name)}`);
      return `${name} ${String(sequence).split("-")[0]} ${count}`;
    });
  return (await Promise.all(counted)).join("\n");
}

/** The same once every node knows of the writes before: a node of a cluster may answer from one that does not yet. */
async function changes(): Promise<string> {
  if (input.nodes > 1) {
    const names = (await ask("GET", "/_all_dbs")) as string[];
    await Promise.all(names.map((name) => ask("POST", `/${encodeURIComponent(name)}/_sync_shards`, {})));
  }
  let last = await changesNow();
  for (let same = 0, asked = 0; input.nodes > 1 && same < 10; asked += 1) {
    if (asked === 100) throw new Error("the nodes did not come to one answer");
    // oxlint-disable-next-line no-await-in-loop -- asked again only after some time.
    await new Promise((later) => setTimeout(later, 100));
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const next = await changesNow();
    same = next === last ? same + 1 : 0;
    last = next;
  }
  return last;
}

const SIGNS = "a/b+c(d)$-_9";
const MANY = 5_000;

let handle: Loose;
await check("the administrator opens the connection", async () => {
  handle = await open(connectionOf(input.admin));
});
if (handle === undefined) process.exit(1);

/** With nodes of the cluster gone: reads go on, and a write says how it was kept. */
async function stoppedChecks(): Promise<void> {
  await check("reads go on with one node of three", async () => {
    equal((await read(handle, text("all_docs", { db: "many" }))).rows.length, MANY + 1);
    equal((await read(handle, text("find", { db: "shop", selector: {} }))).rows.length, 4);
  });
  await check("a write is kept by fewer nodes, and says so", async () => {
    const { rows, warnings } = await read(handle, text("put", { db: "writes", doc: { _id: `few-${runtime}` } }));
    equal(rows[0]?.error, null);
    must(warnings[0]?.startsWith("The write was kept by fewer nodes") === true, warnings.join());
  });
  await check("the overview tells the nodes from the connected ones", async () => {
    const { metrics } = await panel(handle, "overview");
    const value = (id: string) => metrics.find((each: { id: string }) => each.id === id)?.value;
    equal([value("nodes"), value("nodes-connected")], [3, 3 - (input.stopped ?? 0)]);
  });
}

async function pageThrough(statement: string, of: (row: Record<string, unknown>) => unknown): Promise<unknown[]> {
  const found: unknown[] = [];
  let offset = 0;
  for (let more = true; more; offset += 500) {
    // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
    const { rows } = await read(handle, statement, { limit: 501, offset });
    more = rows.length === 501;
    found.push(...rows.slice(0, 500).map(of));
  }
  return found;
}

async function treeChecks(): Promise<void> {
  await check("the tree holds every database but CouchDB's own", async () => {
    const { containers } = await tree(handle, { action: "containers" });
    const names = containers.map(({ name }: Loose) => name);
    equal(names, [SIGNS, "empty", "events", "large", "many", "shop", "types", "writes"]);
  });
  await check("each object is listed, described, shown with its source and read by a click", async () => {
    for (const [db, expected] of [
      ["shop", { documents: 1, view: 2, design: 2 }],
      [SIGNS, { documents: 1, view: 3, design: 1 }],
    ] as const) {
      /* oxlint-disable no-await-in-loop -- one object after the other, so a failure names its own. */
      const { counts } = await tree(handle, { action: "count", container: [db] });
      for (const [kind, count] of Object.entries(expected)) {
        equal([kind, counts[kind].count], [kind, count]);
        const { objects } = await tree(handle, { action: "list", container: [db], kind });
        equal(objects.length, count);
        for (const { path } of objects) {
          const { parts } = note(await impl.objects.source(handle, { path, kind }, context()));
          must(typeof parts[0].text === "string", `no source of ${path}`);
          if (kind === "design") continue;
          const { detail } = await tree(handle, { action: "describe", path, kind });
          must((await read(handle, functions.couchdbTable(path), PAGE)).rows.length > 0, `no row of ${path}`);
          await read(handle, functions.couchdbSelect(path, detail.columns), PAGE);
        }
      }
      /* oxlint-enable no-await-in-loop */
    }
  });
  await check("a database's fields are those of its documents, with the types seen", async () => {
    const { detail } = await tree(handle, { action: "describe", path: ["shop", "_all_docs"], kind: "documents" });
    equal(
      detail.columns.map(({ name, type }: Loose) => `${name} ${type}`),
      [
        ...["_id string", "_rev string", "type string", "total number | string", "note "],
        ...["name string", "price number", "tags array", "stock object"],
      ],
    );
    equal(detail.indexes, [{ name: "by-type", columns: ["type", "price"], unique: false }]);
    // Fifty of these documents are more than one answer may be.
    const { detail: large } = await tree(handle, {
      ...{ action: "describe", path: ["large", "_all_docs"], kind: "documents" },
    });
    equal(large.columns.length, 3);
  });
  await check("health, both panels and the cautions answer", async () => {
    equal(note(await impl.health(handle, context())).description, `CouchDB ${input.version}`);
    const overview = await panel(handle, "overview");
    equal([overview.version, overview.tableCount], [input.version, 8]);
    must(overview.databaseSizeBytes > 0 && overview.uptime !== "N/A", "the size or the uptime is not there");
    equal(overview.metrics.find(({ id }: Loose) => id === "nodes-connected").value, input.nodes);
    const tables = await panel(handle, "tables");
    equal([tables.length, tables.find(({ schemaName }: Loose) => schemaName === "many").rowCount], [8, MANY + 1]);
    equal(note(await impl.testConnection.check(handle, context())).cautions, []);
  });
}

async function readChecks(): Promise<void> {
  await check("a value of every form is the cell it should be", async () => {
    const { rows, texts, warnings } = await read(handle, text("find", { db: "types", selector: {} }));
    const by = new Map(rows.map((row) => [row._id, row]));
    const { int, big, neg, huge, dec, one, small } = by.get("n") as Loose;
    equal([int, big, neg], [1, "9007199254740993", "-9223372036854775808"]);
    equal([huge, dec, one, small], ["123456789012345678901234567890", 1.1, 1, 1.5e-10]);
    const { constructor: own, null: none, b, "(No column name)": empty, o } = by.get("p") as Loose;
    equal([own, none, b, empty, o], ["c", null, true, "empty name", JSON.parse('{"__proto__":{"x":1}}')]);
    equal((by.get("uni") as Loose).t, "\u0000x\ud83d\ude00\u202e");
    must(
      texts.some((each) => each.includes('"big":9007199254740993')),
      "a document's text lost its digits",
    );
    equal(warnings, ["A value nested deeper than 100 levels is shown as text."]);
  });
  for (const [name, statement, count] of [
    ["find", text("find", { db: "many", selector: {} }), MANY],
    ["all_docs", text("all_docs", { db: "many" }), MANY + 1],
    ["view", text("view", { db: "many", design: "m", view: "by_half" }), MANY],
    ["view, descending", text("view", { db: "many", design: "m", view: "by_half", descending: true }), MANY],
    ["view, by keys", text("view", { db: "many", design: "m", view: "by_half", keys: [4, 0] }), 2_000],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one check after the other.
    await check(`${name}: every page as Studio asks for it, the last to the end, and no row twice`, async () => {
      const found = await pageThrough(statement, ({ _id, id }) => id ?? _id);
      equal([found.length, new Set(found).size], [count, count]);
      equal((await read(handle, statement)).rows.length, count);
    });
  }
  await check("a document that emits one key several times is read whole over every border", async () => {
    const statement = text("view", { db: SIGNS, design: "a/b", view: "id" });
    const found: unknown[] = [];
    for (let offset = 0; offset < 18; offset += 2) {
      // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
      const { rows } = await read(handle, statement, { limit: 2, offset });
      found.push(...rows.map(({ id }) => id));
    }
    equal(found.join(" "), ["a", "b", "c", "d", "e", "f f/\u00fc"].flatMap((id) => [id, id, id]).join(" "));
  });
  await check("a document that is deleted between two pages of a view takes no row of another with it", async () => {
    const name = `border-${process.versions.bun === undefined ? "node" : "bun"}`;
    await ask("PUT", `/${name}`);
    const map = "function (doc) { emit(doc._id, 1); if (doc.twice) emit(doc._id, 1); }";
    const letters = ["a", "b", "c", "d", "e"].map((_id) => ({ _id, twice: _id === "b" }));
    await ask("POST", `/${name}/_bulk_docs`, { docs: [...letters, { _id: "_design/m", views: { v: { map } } }] });
    const statement = text("view", { db: name, design: "m", view: "v" });
    // A node of a cluster that does not know of the deletion yet may still answer the row of b that was not read.
    const page = async (offset: number) =>
      (await read(handle, statement, { limit: 2, offset })).rows.map(({ id }) => id);
    equal(await page(0), ["a", "b"]);
    const { _rev: rev } = await ask("GET", `/${name}/b`);
    await ask("DELETE", `/${name}/b?rev=${rev}`);
    const rest = [...(await page(2)), ...(await page(4))];
    equal(input.nodes > 1 ? rest.filter((id) => id !== "b") : rest, ["c", "d", "e"]);
    await ask("DELETE", `/${name}`);
  });
  await check("a field with a very long name is left out, and all_docs shows it", async () => {
    const [name, id] = ["n".repeat(1_001), `long-${runtime}`];
    await read(handle, text("put", { db: "writes", doc: { _id: id, short: 1, [name]: 2 } }));
    const found = await read(handle, text("get", { db: "writes", id }));
    equal([Object.keys(found.rows[0] ?? {}), found.warnings.length], [["_id", "_rev", "short"], 1]);
    const { rows } = await read(handle, text("all_docs", { db: "writes", key: id, include_docs: true }));
    const document = rows[0]?.doc as Record<string, unknown> | undefined;
    equal(document?.[name], 2);
  });
  await check("a document whose two keys are equal to the server is read as the server answers it whole", async () => {
    const name = `equal-${process.versions.bun === undefined ? "node" : "bun"}`;
    await ask("PUT", `/${name}`);
    const map = 'function (doc) { emit("\\u00e9", 1); emit("e\\u0301", 2); }';
    await ask("POST", `/${name}/_bulk_docs`, { docs: [{ _id: "a" }, { _id: "_design/m", views: { v: { map } } }] });
    const statement = text("view", { db: name, design: "m", view: "v" });
    const values: unknown[] = [];
    for (const offset of [0, 1]) {
      // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
      values.push(...(await read(handle, statement, { limit: 1, offset })).rows.map(({ value }) => value));
    }
    // Of two such keys of one document 3.5.4 keeps one row, and 3.4.3 both.
    const { rows } = await ask("POST", `/${name}/_design/m/_view/v`, {});
    equal(
      values,
      (rows as { value: number }[]).map(({ value }) => value),
    );
    await ask("DELETE", `/${name}`);
  });
  await check("such keys that a document emits several times each come once each, in parts of any size", async () => {
    const name = `equals-${process.versions.bun === undefined ? "node" : "bun"}`;
    await ask("PUT", `/${name}`);
    const map =
      'function (doc) { emit("\\u00e9", 1); emit("e\\u0301", 2); emit("\\u00e9", 3); emit("e\\u0301", 4); emit("f", 5); }';
    const docs = [{ _id: "a" }, { _id: "b" }, { _id: "_design/m", views: { v: { map } } }];
    await ask("POST", `/${name}/_bulk_docs`, { docs });
    const { rows } = await ask("POST", `/${name}/_design/m/_view/v`, {});
    const whole = (rows as { id: string; value: number }[]).map(({ id, value }) => `${id}${value}`);
    const statement = text("view", { db: name, design: "m", view: "v" });
    for (const limit of [1, 2, 3, 4]) {
      const found: string[] = [];
      for (let offset = 0; offset < whole.length; offset += limit) {
        // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
        const page = await read(handle, statement, { limit, offset });
        found.push(...page.rows.map(({ id, value }) => `${id}${value}`));
      }
      equal(found, whole);
    }
    await ask("DELETE", `/${name}`);
  });
  await check("a part that is larger than one answer may be is read in smaller ones", async () => {
    const { rows } = await read(handle, text("find", { db: "large", selector: {} }));
    equal([rows.length, new Set(rows.map(({ _id }) => _id)).size], [20, 20]);
    equal((await read(handle, text("all_docs", { db: "large", include_docs: true }))).rows.length, 20);
  });
  await check("a limit and a skip are those of the whole result", async () => {
    const members = { db: "many", limit: 700, skip: 10 };
    const { rows } = await read(handle, text("find", { ...members, selector: {} }));
    equal([rows.length, rows[0]?.n, rows[699]?.n], [700, 10, 709]);
    equal((await read(handle, text("all_docs", members))).rows.length, 700);
  });
  await check("a partition is read by each of the reads that take one", async () => {
    const members = { db: "events", partition: "p" };
    const reads = [
      ["find", { ...members, selector: {} }],
      ["all_docs", members],
      ["view", { ...members, design: "d", view: "v" }],
    ] as const;
    for (const [operation, each] of reads) {
      // oxlint-disable-next-line no-await-in-loop -- one read at a time, so a failure names its own.
      equal([operation, (await read(handle, text(operation, each))).rows.length], [operation, 3]);
    }
    const { rows } = await read(handle, text("explain", { ...members, selector: {} }));
    equal([rows.length, rows[0]?.partitioned], [1, true]);
  });
  await check("get shows each open revision, and one that is named", async () => {
    const all = await read(handle, text("get", { db: "writes", id: "cf" }));
    equal([all.rows.map(({ v }) => v), all.warnings.length], [["right", "left"], 1]);
    equal((await read(handle, text("get", { db: "writes", id: "cf", rev: "1-aaa" }))).rows[0]?.v, "left");
    for (const members of [{ id: "none" }, { id: "cf", rev: "1-ccc" }]) {
      // oxlint-disable-next-line no-await-in-loop -- one read at a time, so a failure names its own.
      const refused = await refusal(read(handle, text("get", { db: "writes", ...members })));
      must(refused.startsWith("This database has no document with that id"), refused);
    }
  });
  await check("a missing index is said where one would help", async () => {
    const { warnings } = await read(handle, text("find", { db: "shop", selector: { total: 5 } }));
    equal(warnings.length, 1);
    must(warnings[0]?.startsWith("No matching index found") === true, warnings.join());
    equal((await read(handle, text("find", { db: "shop", selector: {} }))).warnings, []);
  });
  await check("a cancel ends its run, and the connection goes on", async () => {
    const running = read(handle, text("find", { db: "large", selector: {} }), undefined, { runId: "live-run" });
    const ended = refusal(running);
    equal(await impl.console.cancel(handle, { runId: "live-run" }, context()), { cancelled: true });
    must((await ended).startsWith("The request was cancelled."), await ended);
    equal(await impl.console.cancel(handle, { runId: "live-run" }, context()), { cancelled: false });
    equal((await read(handle, functions.couchdbTable(["shop", "_all_docs"]))).rows.length, 4);
  });
  await check("a database, a design document and a view that are not there are named", async () => {
    for (const [statement, sentence] of [
      [text("find", { db: "nope", selector: {} }), 'This server has no database named "nope".'],
      [text("view", { db: "shop", design: "nope", view: "v" }), 'This database has no design document "nope"'],
      [text("view", { db: "shop", design: "main", view: "v" }), 'or it has no view "v".'],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one read at a time, so a failure names its own.
      const refused = await refusal(read(handle, statement));
      must(refused.includes(sentence), refused);
    }
  });
  if (input.large !== true) return;
  await check("a database of 300,000 documents is read to its end by find and by all_docs", async () => {
    await ask("PUT", "/huge");
    for (let from = 0; from < 300_000; from += 10_000) {
      const docs = Array.from({ length: 10_000 }, (_, at) => ({ _id: `d${String(from + at).padStart(6, "0")}`, at }));
      // oxlint-disable-next-line no-await-in-loop -- one request at a time, so they are never held together.
      await ask("POST", "/huge/_bulk_docs", { docs });
    }
    for (const statement of [text("find", { db: "huge", selector: {} }), text("all_docs", { db: "huge" })]) {
      // oxlint-disable-next-line no-await-in-loop -- one read at a time, whose rows are let go before the next.
      const { rows } = await read(handle, statement);
      equal([rows.length, new Set(rows.map(({ _id, id }) => id ?? _id)).size], [300_000, 300_000]);
    }
    await ask("DELETE", "/huge");
  });
}

/** Every write the editor has, on a document and on what is no document of the user's. */
const WRITES = [
  text("put", { db: "writes", doc: { _id: "sent" } }),
  text("put", { db: "writes", doc: {} }),
  text("put", { db: "writes", doc: { _id: "cf", _rev: "1-bbb" } }),
  text("delete", { db: "writes", id: "cf", rev: "1-bbb" }),
  text("bulk_docs", { db: "writes", docs: [{ _id: "sent" }, {}] }),
  text("bulk_docs", { db: "writes", docs: [{ _id: "cf", _rev: "1-bbb", _deleted: true }] }),
];
const NEVER = [
  ...["_design/x", "_local/x", "_x"].flatMap((id) => [
    text("put", { db: "writes", doc: { _id: id } }),
    text("delete", { db: "writes", id, rev: "1-a" }),
    text("bulk_docs", { db: "writes", docs: [{ _id: id }] }),
    text("put", { db: "writes", doc: { _id: id } }).replace("_", "\\u005f"),
  ]),
  ...["_users", "_replicator", "_global_changes", "shop/_users", "shop/_replicator", "..", "shop%2F_users"].flatMap(
    (db) => [
      text("put", { db, doc: { _id: "x" } }),
      text("find", { db, selector: {} }),
      text("all_docs", { db }),
      text("get", { db, id: "org.couchdb.user:reader" }),
    ],
  ),
  ...["new_edits", "w", "batch"].map((member) => text("bulk_docs", { db: "writes", docs: [{}], [member]: false })),
  ...["_conflicts", "_revisions", "_other"].map((name) => text("put", { db: "writes", doc: { [name]: [] } })),
  text("view", { db: "shop", design: "..", view: ".." }),
  text("view", { db: "shop", design: "main", view: "" }),
  text("find", { db: "shop", selector: {}, bookmark: "nil" }),
];

async function writeChecks(): Promise<void> {
  await check(
    `none of ${WRITES.length + NEVER.length} texts changes a database on a read-only connection`,
    async () => {
      const before = await changes();
      const readOnly = await open(connectionOf(input.admin), true);
      for (const statement of [...WRITES, ...NEVER]) {
        // oxlint-disable-next-line no-await-in-loop -- one text at a time, so a failure names its own.
        const refused = await refusal(read(readOnly, statement));
        must(refused.endsWith("Nothing was sent."), `${statement}: ${refused}`);
      }
      equal((await read(readOnly, functions.couchdbTable(["shop", "_all_docs"]))).rows.length, 4);
      await impl.close(readOnly, context());
      equal(await changes(), before);
    },
  );
  await check(`${NEVER.length} of them send nothing on a connection that writes either`, async () => {
    const before = await changes();
    for (const statement of NEVER) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const refused = await refusal(read(handle, statement));
      must(refused.endsWith("Nothing was sent."), `${statement}: ${refused}`);
    }
    equal(await changes(), before);
  });
  await check("a document is made, changed and deleted, each with the revision before", async () => {
    const id = `d ${runtime}/?#%`;
    const [made] = (
      await read(
        handle,
        `{"put": {"db": "writes", "doc": {"_id": ${JSON.stringify(id)}, "n": 9007199254740993, "t": 1.10}}}`,
      )
    ).rows;
    const document = async () => (await read(handle, text("get", { db: "writes", id }))).rows[0];
    equal((await document())?.n, "9007199254740993");
    must(
      (await refusal(read(handle, text("put", { db: "writes", doc: { _id: id } })))).startsWith(
        "The document was not written",
      ),
      "a second one was made",
    );
    const [changed] = (await read(handle, text("put", { db: "writes", doc: { _id: id, _rev: made?.rev, n: 2 } }))).rows;
    equal(await document(), { _id: id, _rev: changed?.rev, n: 2 });
    must(
      (await refusal(read(handle, text("delete", { db: "writes", id, rev: made?.rev })))).includes("since the _rev"),
      "an old revision deleted",
    );
    await read(handle, text("delete", { db: "writes", id, rev: changed?.rev }));
    must((await refusal(document())).startsWith("This document is deleted."), "it is still there");
  });
  await check("bulk_docs says of each document whether it was written", async () => {
    const id = `bulk ${runtime}`;
    const [made] = (await read(handle, text("put", { db: "writes", doc: { _id: id } }))).rows;
    const { rows, warnings } = await read(handle, text("bulk_docs", { db: "writes", docs: [{ _id: id }, { v: 1 }] }));
    equal(
      rows.map(({ error }) => error),
      ["conflict", null],
    );
    equal(warnings, ["Not written: 1 of 2 documents. See error and reason."]);
    const gone = [
      { _id: id, _rev: made?.rev, _deleted: true },
      { _id: rows[1]?.id, _rev: rows[1]?.rev, _deleted: true },
    ];
    equal(
      (await read(handle, text("bulk_docs", { db: "writes", docs: gone }))).rows.map(({ error }) => error),
      [null, null],
    );
  });
  await check("a write without the stub of an attachment drops it, and one with it keeps it", async () => {
    const id = `att ${runtime}`;
    const attached = { "a.txt": { content_type: "text/plain", data: "aGVsbG8=" } };
    await ask("POST", "/writes/_bulk_docs", { docs: [{ _id: id, _attachments: attached }] });
    const document = async () => (await read(handle, text("get", { db: "writes", id }))).rows[0] ?? {};
    await read(handle, text("put", { db: "writes", doc: { ...(await document()), v: 1 } }));
    must(Object.hasOwn(await document(), "_attachments"), "the attachment is gone");
    const { _rev } = await document();
    await read(handle, text("put", { db: "writes", doc: { _id: id, _rev, v: 2 } }));
    must(!Object.hasOwn(await document(), "_attachments"), "the attachment is still there");
    const refused = await refusal(
      read(handle, text("put", { db: "writes", doc: { _id: id, _attachments: attached } })),
    );
    must(refused.endsWith("Nothing was sent."), refused);
    const { _rev: last } = await document();
    await read(handle, text("delete", { db: "writes", id, rev: last }));
  });
  await check("a design document's own rule refuses a document with its reason", async () => {
    const refused = await refusal(read(handle, text("put", { db: "shop", doc: { forbidden: true } })));
    equal(refused, "The database refused the document: not here.");
  });
}

async function userChecks(): Promise<void> {
  const { reader, stranger } = input.users;
  await check("a wrong password and none are told apart from a right one", async () => {
    const wrong = await refusal(open(connectionOf({ ...input.admin, password: "wrong" })));
    must(wrong.startsWith("The server refused the user name or the password."), wrong);
    const nobody = await open({ host: "127.0.0.1", port: input.port });
    const refused = await refusal(read(nobody, functions.couchdbTable(["shop", "_all_docs"])));
    must(refused.length > 0, refused);
    await impl.close(nobody, context());
  });
  await check("a user who may not list databases works in the one that is filled in", async () => {
    const lost = await open(connectionOf(reader));
    const { containers, needsConfiguration } = await tree(lost, { action: "containers" });
    equal([containers.length, needsConfiguration.startsWith("fill in Database")], [0, true]);
    equal(note(await impl.testConnection.check(lost, context())).cautions[0].id, "databases-not-listed");
    await impl.close(lost, context());
    const own = await open({ ...connectionOf(reader), database: "shop" });
    equal((await tree(own, { action: "containers" })).containers.length, 1);
    equal((await tree(own, { action: "count", container: ["shop"] })).counts.view, { count: 2 });
    equal((await read(own, functions.couchdbTable(["shop", "_all_docs"]))).rows.length, 4);
    const overview = await panel(own, "overview");
    equal([overview.tableCount, overview.uptime], [1, "N/A"]);
    equal((await panel(own, "tables")).length, 1);
    equal(note(await impl.testConnection.check(own, context())).cautions, []);
    await impl.close(own, context());
  });
  await check("a user of no database is told what they may not do", async () => {
    const other = await open({ ...connectionOf(stranger), database: "shop" });
    equal(note(await impl.testConnection.check(other, context())).cautions[0].id, "database-not-readable");
    for (const statement of [functions.couchdbTable(["shop", "_all_docs"]), text("put", { db: "shop", doc: {} })]) {
      // oxlint-disable-next-line no-await-in-loop -- one text at a time, so a failure names its own.
      const refused = await refusal(read(other, statement));
      must(refused.startsWith("This user may not "), refused);
    }
    await impl.close(other, context());
  });
}

if (input.stopped === undefined) {
  await treeChecks();
  await readChecks();
  await writeChecks();
  await userChecks();
} else {
  await stoppedChecks();
}

const secrets = [input.admin, ...Object.values(input.users)].map(({ password }) => password);
await check(`no password in anything that was answered or refused (${seen.length} answers)`, async () => {
  const everything = seen.join("\n");
  equal(secrets.filter((secret) => everything.includes(secret)).length, 0);
});

await impl.close(handle, context());
const nodes = input.nodes === 1 ? "one node" : `${input.nodes - (input.stopped ?? 0)} of ${input.nodes} nodes`;
console.log(`CouchDB ${input.version}, ${nodes}, on ${runtime}: ${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
