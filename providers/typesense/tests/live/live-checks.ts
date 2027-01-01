/**
 * The live check's own checks: the package's built bundle against a real server, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (typesense-live.ts writes it) with the bundle's path, the server and its keys. It
 * prints one line for each check, never a key, and exits with 1 when one failed.
 */
import { lookup as resolve } from "node:dns";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface Input {
  readonly bundle: string;
  readonly version: string;
  readonly mode: "keyed" | "tls" | "small" | "cluster";
  readonly port: number;
  readonly admin: string;
  readonly ca?: string;
  readonly keys: Readonly<Record<string, string>>;
  readonly orders: number;
  readonly vectors: number;
  /** The other nodes of a cluster, by their containers. */
  readonly others: readonly string[];
  /** The container of the service a model is asked at, where the machine has an image for it. */
  readonly listener?: string;
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;
const functions = record.functions.typesense;
const IS_OLD = input.version.startsWith("29.");

const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
/** Everything the package answered or refused, to look for keys in. */
const seen: string[] = [];
let failed = 0;
let passed = 0;

const socketEgress = {
  lookup: () => (host: string, options: Loose, callback: Loose) => resolve(host, options, callback),
};
const context = (signal = AbortSignal.timeout(60_000)) => ({
  deadline: Date.now() + 60_000,
  signal,
  env: { get: () => undefined },
  socketEgress,
});

const connectionOf = (password = input.admin, more: object = {}) => ({
  host: "127.0.0.1",
  port: input.port,
  password,
  ...more,
});
const tls = input.ca === undefined ? {} : { tls: { mode: "verify-full", caCert: input.ca } };

async function open(connection: object, rest: object = tls): Promise<Loose> {
  const { handle, serverVersion } = await impl.open({
    ...context(),
    engine: "typesense",
    connectionId: "live",
    connection,
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: {
      readOnly: false,
      sendsStatements: true,
      allowExternalFileAccess: false,
      refuseWrites: false,
      managed: false,
      literalSeedFile: false,
    },
    ...rest,
  });
  if (serverVersion !== undefined) equal(serverVersion, input.version);
  return handle;
}

/** Asks the server itself, as another client does. */
function elsewhere(method: string, path: string, body?: unknown): Promise<Loose> {
  return new Promise((answer, fail) => {
    const text = body === undefined || typeof body === "string" ? body : JSON.stringify(body);
    const headers = {
      "x-typesense-api-key": input.admin,
      ...(text === undefined ? {} : { "content-length": Buffer.byteLength(text) }),
    };
    const send = input.ca === undefined ? httpRequest : httpsRequest;
    const sent = send({ host: "127.0.0.1", port: input.port, method, path, headers, ca: input.ca }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        const said = Buffer.concat(chunks).toString("utf8");
        // An import answers a line for each document.
        answer(path.includes("/import") ? said : JSON.parse(said || "null"));
      });
      response.on("error", fail);
    });
    sent.on("error", fail);
    sent.end(text);
  });
}

const pause = (ms: number) => new Promise<void>((resume) => setTimeout(resume, ms));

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

const search = (members: object, collection = "orders") => ({ search: { collection, q: "*", ...members } });
const ids = (rows: readonly Record<string, unknown>[]) => rows.map(({ id }) => id as string);
const noTwice = (found: readonly string[]) => equal(new Set(found).size, found.length);

/** Reads `request` page by page as Studio does, with `between` run behind each page. */
async function paged(handle: Loose, request: object, size: number, between = async () => {}): Promise<string[]> {
  const found: string[] = [];
  for (let more = true; more;) {
    /* oxlint-disable no-await-in-loop -- each page goes on from the one before it. */
    const { rows } = await read(handle, request, { limit: size + 1, offset: found.length });
    more = rows.length > size;
    found.push(...ids(rows.slice(0, size)));
    if (more) await between();
    /* oxlint-enable no-await-in-loop */
  }
  return found;
}

/** What the server holds beside its load, to tell whether a run changed it. */
async function everything(): Promise<string> {
  const lists = [
    "/collections",
    "/aliases",
    "/presets",
    "/stopwords",
    "/analytics/rules",
    "/keys",
    ...(IS_OLD ? ["/collections/shop/synonyms", "/collections/shop/overrides"] : ["/synonym_sets", "/curation_sets"]),
  ];
  const held: unknown[] = [];
  // oxlint-disable-next-line no-await-in-loop -- one list after the other.
  for (const path of lists) held.push(await elsewhere("GET", path));
  return JSON.stringify(held);
}

let handle: Loose;
await check("the connection opens, and health names the version", async () => {
  handle = await open(connectionOf());
  const { description } = note(await impl.health(handle, context()));
  must(description.startsWith(`Typesense ${input.version}`), description);
  const { cautions } = note(await impl.testConnection.check(handle, context()));
  equal(
    cautions.map(({ id }: Loose) => id),
    ["admin-key"],
  );
});
if (handle === undefined) process.exit(1);

/** Every row of a collection, by each way to put them in an order. */
async function checkPages(): Promise<void> {
  const orders: readonly object[] = [
    {},
    { sort_by: "amount:asc" },
    { sort_by: "region:desc,n:asc" },
    { q: "order", query_by: "name" },
    { q: "order", query_by: "name", sort_by: "_text_match:desc,amount:desc" },
    { filter_by: "region:=eu", sort_by: "_eval(n:<100):desc" },
  ];
  for (const members of orders) {
    /* oxlint-disable no-await-in-loop -- one search after the other. */
    const found = await paged(handle, search({ ...members, include_fields: "n" }), 700);
    const want = "filter_by" in members ? Math.ceil(input.orders / 3) : input.orders;
    equal(found.length, want);
    noTwice(found);
    /* oxlint-enable no-await-in-loop */
  }
}

if (input.mode === "tls") {
  await check("another authority and a plain request are refused", async () => {
    await refusal(open(connectionOf(), { tls: { mode: "verify-system" } }));
    await refusal(open(connectionOf(), { tls: { mode: "disable" } }));
    await impl.close(await open(connectionOf(), { tls: { mode: "require" } }));
    equal((await read(handle, search({ limit: 3 }))).rows.length, 3);
  });
}

if (input.mode === "small") {
  await check("a server that gives fewer hits to one search is read to the end", async () => {
    await checkPages();
    const { rows, warnings } = await read(handle, search({ sort_by: "_rand():asc" }));
    equal([rows.length, warnings.length], [100, 1]);
  });
}

if (input.mode === "cluster") {
  await check("a node that lost the others says so, and a page that is open is not taken for whole", async () => {
    const SIZE = 40;
    const page = (nth: number) => read(handle, search({}), { limit: SIZE + 1, offset: nth * SIZE });
    equal((await page(0)).rows.length, SIZE + 1);
    for (const name of input.others) execFileSync("docker", ["stop", "--time", "1", name], { stdio: "ignore" });
    const started = Date.now();
    let said = "";
    for (let nth = 1; said === "" && nth * SIZE < input.orders; nth += 1) {
      // oxlint-disable-next-line no-await-in-loop -- page after page, until the node gives up its leader.
      said = await page(nth).then(
        () => "",
        ({ message }: Error) => message,
      );
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await pause(500);
    }
    console.log(`      ${Math.round((Date.now() - started) / 1_000)} seconds after the loss a page says: ${said}`);
    must(said.startsWith("This node is not ready"), said);
    must((await refusal(impl.health(handle, context()))).startsWith("This node is not ready"), "health answered");
    must((await refusal(open(connectionOf()))).startsWith("This node is not ready"), "it was opened");
  });
}

/** Everything else, on the server whose keys differ. */
async function checkAll(): Promise<void> {
  const before = await everything();

  await check("the tree lists what is there, and where the version keeps the rest", async () => {
    const { counts } = await tree(handle, { action: "count", container: [] });
    const count = (kind: string) => counts[kind].count ?? "elsewhere";
    equal(["collection", "alias", "synonym_set", "curation_set", "preset", "stopwords", "analytics_rule"].map(count), [
      10,
      2,
      IS_OLD ? "elsewhere" : 1,
      IS_OLD ? "elsewhere" : 1,
      1,
      1,
      1,
    ]);
    const { details, truncated } = await tree(handle, { action: "describeMany", container: [], kind: "collection" });
    equal([details.length, truncated], [10, undefined]);
  });

  await check("every object that is listed has a source", async () => {
    for (const kind of ["collection", "alias", "preset", "stopwords", "analytics_rule", "key", "synonym_set"]) {
      if (IS_OLD && kind === "synonym_set") continue;
      /* oxlint-disable no-await-in-loop -- one object after the other. */
      const { objects } = await tree(handle, { action: "list", container: [], kind });
      must(objects.length > 0, `no ${kind}`);
      for (const { path } of objects.filter(({ name }: Loose) => name !== "..")) {
        const { parts } = note(await impl.objects.source(handle, { path, kind }, context()));
        must(parts[0].text.startsWith("{"), `${kind} ${path}`);
      }
      /* oxlint-enable no-await-in-loop */
    }
    must(
      (await refusal(impl.objects.source(handle, { path: [".."], kind: "collection" }, context()))).includes(
        "cannot stand in an address",
      ),
      "a name of two dots was sent",
    );
    equal((await read(handle, search({}, ".."))).rows, []);
    equal((await read(handle, search({}, "a/b c"))).rows, []);
  });

  await check("both panels answer", async () => {
    const overview = await panel(handle, "overview");
    equal([overview.version, overview.tableCount], [input.version, 10]);
    const metrics = Object.fromEntries(overview.metrics.map(({ id, value }: Loose) => [id, value]));
    must(metrics.memory > 1_000_000 && metrics["system-memory"] > 1_000_000 && metrics.disk > 0, "no figures");
    const [first] = await panel(handle, "tables");
    equal([first.tableName, first.rowCount], ["orders", input.orders]);
  });

  await check("a value of every form is the cell it should be", async () => {
    const { rows, texts } = await read(handle, search({}, "types"));
    const row = rows.find(({ id }) => id === "1") ?? {};
    equal(
      [row.i64, row.least, row.most, row.past],
      ["9007199254740993", "-9223372036854775808", "18446744073709551615", 18446744073709552000],
    );
    equal([row.i32, row.f, row.b, row.s, row.sa, row.half], [7, 0.1, true, "Every type", ["a", "b"], 1.1]);
    equal([row.geo, row.free], [[48.85, 2.29], { a: { b: "9007199254740993" } }]);
    equal(texts.toSorted(), ["[1,9007199254740993]", '{"a":{"b":9007199254740993}}']);
  });

  await check("the requests Studio writes are taken", async () => {
    for (const name of ["orders", "vectors", "types", "auto", "a/b c"]) {
      /* oxlint-disable no-await-in-loop -- one collection after the other. */
      const { detail } = await tree(handle, { action: "describe", path: [name], kind: "collection" });
      for (const write of [functions.typesenseTable, functions.typesenseSelect]) {
        const { rows } = await read(handle, write([name], detail.columns));
        must(
          rows.every((row) => !("v" in row)),
          "a vector is read",
        );
        if (name === "orders") equal(rows.length, 50);
      }
      /* oxlint-enable no-await-in-loop */
    }
  });

  await check("every page as Studio asks for it, and no document twice, whatever the order", checkPages);

  await check("a search with its match, its highlight, its distance and its curation", async () => {
    const text = await read(handle, search({ q: "order 77", query_by: "name", limit: 1 }));
    must(text.rows[0]?._text_match !== undefined && text.rows[0]?._highlight !== undefined, "no match is told");
    const geo = await read(handle, search({ sort_by: "geo(48.85, 2.29):asc", limit: 2 }, "types"));
    equal(
      geo.rows.map((row) => row._geo_distance_meters),
      [{ geo: 0 }, undefined],
    );
    const near = await read(handle, search({ vector_query: "v:([0.1, 0.2, 0.3, 0.4], k: 20)" }, "vectors"));
    equal(near.rows.length, 20);
    must(typeof near.rows[0]?._vector_distance === "number", "no distance");
    const placed = await read(handle, search({}, "shop"));
    equal([placed.rows[0]?.id, placed.rows[0]?._curated, placed.rows.length], ["3", true, 19]);
    must(placed.warnings[0]?.startsWith("A curation of this collection"), "the curation is not told");
    const off = await read(handle, search({ enable_curations: false }, "shop"));
    equal([off.rows.length, off.warnings], [20, []]);
  });

  await check("a search whose order is one of each request is read with one", async () => {
    for (const [members, collection] of [
      [{ sort_by: "_rand(5):asc" }, "orders"],
      [{ vector_query: "v:([0.1, 0.2, 0.3, 0.4])" }, "vectors"],
      [{ q: "doc", query_by: "t", vector_query: "v:([0.1, 0.2, 0.3, 0.4], k: 300)" }, "vectors"],
      [{ q: "order", query_by: "name", sort_by: "_text_match(buckets: 5):desc,n:desc" }, "orders"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one search after the other.
      const { rows, warnings } = await read(handle, search(members, collection));
      equal(rows.length, 250);
      must(warnings.length === 1 && warnings[0]?.startsWith("The first 250 hits"), warnings.join("|"));
    }
  });

  await check("facets with their counts and figures", async () => {
    const { rows, warnings } = await read(handle, search({ facet_by: "region,amount", max_facet_values: 5 }));
    equal(rows.length, 3 + 5 + 1);
    equal(
      rows.filter(({ facet }) => facet === "region").reduce((sum, { count }) => sum + (count as number), 0),
      input.orders,
    );
    equal([rows.at(-1)?.min, rows.at(-1)?.max, warnings.length], [0, 148.5, 1]);
  });

  await check("the id comes with the fields that are named, and is asked for where it was taken out", async () => {
    equal((await read(handle, search({ include_fields: "n", sort_by: "n:asc", limit: 1 }))).rows, [{ id: "0", n: 0 }]);
    for (const include_fields of ["*", "", "$orders(name)"]) {
      // oxlint-disable-next-line no-await-in-loop -- one search after the other.
      const { rows } = await read(handle, search({ include_fields, limit: 1 }, "notes"));
      must(Object.keys(rows[0] ?? {}).includes("text"), `${include_fields} left the document out`);
    }
    for (const exclude_fields of ["*", "id", "i*"]) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const said = await refusal(read(handle, search({ exclude_fields, limit: 1 })));
      must(said.startsWith("Each row needs its id here."), said);
    }
    const near = await read(handle, search({ exclude_fields: "n*", limit: 1 }));
    must(Object.keys(near.rows[0] ?? {}).includes("id"), "the id is gone");
  });

  await check("what the server refuses is told in its words", async () => {
    must((await refusal(read(handle, search({ sort_by: "nope:asc" })))).includes("`nope`"), "no field is named");
    must((await refusal(read(handle, search({ filter_by: "n:>" })))).includes("`n`"), "no field is named");
    equal(await refusal(read(handle, search({}, "nope"))), 'The collection "nope" does not exist.');
    equal((await read(handle, search({ limit: 0 }))).warnings, [
      `${input.orders.toLocaleString("en-US")} documents match.`,
    ]);
  });

  await check("a page goes on beside writers, and every document nobody wrote to is given once", async () => {
    const name = `written-${runtime.startsWith("Bun") ? "bun" : "node"}`;
    await elsewhere("POST", "/collections", {
      name,
      fields: [
        { name: "same", type: "string" },
        { name: "n", type: "int32" },
      ],
    });
    const import_ = (from: number, count: number) =>
      elsewhere(
        "POST",
        `/collections/${name}/documents/import?action=upsert`,
        Array.from({ length: count }, (_, at) => JSON.stringify({ id: `d${from + at}`, same: "x", n: at % 7 })).join(
          "\n",
        ),
      );
    try {
      for (const [members, size] of [
        [{}, 300],
        [{ sort_by: "n:asc", include_fields: "same" }, 300],
        [{ include_fields: "same" }, 40],
      ] as const) {
        /* oxlint-disable no-await-in-loop -- one read at a time, each with its own writes. */
        await import_(0, 1_500);
        let next = 10_000;
        const touched = new Set<string>();
        const found = await paged(handle, search(members, name), size, async () => {
          const gone = (next * 7) % 1_500;
          const ids = Array.from({ length: 20 }, (_, at) => `d${(gone + at * 31) % 1_500}`);
          for (const id of ids) touched.add(id);
          await elsewhere("DELETE", `/collections/${name}/documents?filter_by=id:[${ids.join(",")}]`);
          await import_(next, 13);
          next += 13;
        });
        const given = new Map<string, number>();
        for (const id of found) given.set(id, (given.get(id) ?? 0) + 1);
        const wrong = Array.from({ length: 1_500 }, (_, at) => `d${at}`).filter(
          (id) => !touched.has(id) && given.get(id) !== 1,
        );
        equal(wrong, []);
        must(touched.size > 50, "nobody wrote");
        /* oxlint-enable no-await-in-loop */
      }
    } finally {
      await elsewhere("DELETE", `/collections/${name}`);
    }
  });

  await check("a search the server stops after its time says so", async () => {
    const { rows, warnings } = await read(
      handle,
      search({ q: "ordr 7", query_by: "name", num_typos: 2, search_cutoff_ms: 1, exhaustive_search: true }),
    ).catch((error: Error) => ({ rows: [], warnings: [note(error.message)] }));
    console.log(`      with 1 ms it gave ${rows.length} rows, and said: ${warnings.join(" ") || "nothing"}`);
    must(warnings.length > 0 || rows.length === input.orders, "rows are missing without a word");
  });

  await check("each kind of key opens as far as it goes", async () => {
    const cautionsOf = async (key: string, more?: object) => {
      const session = await open(connectionOf(input.keys[key], more));
      const { cautions } = note(await impl.testConnection.check(session, context()));
      return { session, cautions: cautions.map(({ id }: Loose) => id) as string[] };
    };
    const reader = await cautionsOf("reader");
    equal(reader.cautions, []);
    await impl.close(reader.session);

    const two = await cautionsOf("ofTwo");
    equal(two.cautions, []);
    const { objects } = await tree(two.session, { action: "list", container: [], kind: "collection" });
    equal(
      objects.map(({ name }: Loose) => name),
      ["orders", "shop"],
    );
    must((await refusal(read(two.session, search({}, "types")))).includes("may not search"), "it was searched");
    await impl.close(two.session);

    const searcher = await cautionsOf("searcher");
    equal(searcher.cautions, ["version-unknown", "not-listed"]);
    equal((await read(searcher.session, search({ limit: 3 }))).rows.length, 3);
    equal(note(await impl.health(searcher.session, context())).description, "Typesense");
    await impl.close(searcher.session);

    must((await refusal(open(connectionOf(input.keys.ofOne)))).includes("put one of them in Collection"), "no way on");
    must((await refusal(open(connectionOf(input.keys.ofOne, { collection: "shop" })))).includes("in Collection"), "");
    const one = await cautionsOf("ofOne", { collection: "orders" });
    equal((await read(one.session, search({ limit: 3 }))).rows.length, 3);
    await impl.close(one.session);

    const bounded = await cautionsOf("bounded");
    const few = await read(bounded.session, search({})).catch((error: Error) => note(error.message));
    console.log(
      `      a key that bounds a search to 7 hits: ${typeof few === "string" ? few : `${few.rows.length} rows, ${few.warnings.join(" ")}`}`,
    );
    await impl.close(bounded.session);

    for (const password of [input.keys.late, "wrong-key-of-nobody-0000001", ""]) {
      // oxlint-disable-next-line no-await-in-loop -- one key after the other.
      await refusal(open(connectionOf(password)));
    }
  });

  await check("a key for one collection reads what a reference of it leads to, and nothing else of that", async () => {
    const made = await elsewhere("POST", "/keys", {
      description: "of notes",
      actions: ["documents:search"],
      collections: ["notes"],
    });
    try {
      const session = await open(connectionOf(made.value, { collection: "notes" }));
      await refusal(read(session, search({ limit: 1 })));
      const { rows } = await read(session, search({ include_fields: "$orders(name)", limit: 1 }, "notes"));
      must(JSON.stringify(rows).includes("order "), `no order was joined: ${JSON.stringify(rows)}`);
      await impl.close(session);
    } finally {
      await elsewhere("DELETE", `/keys/${made.id}`);
    }
  });

  await check("a key that lacks one action is told which one, and keeps the rest", async () => {
    const calls: Readonly<Record<string, (session: Loose) => Promise<unknown>>> = {
      "documents:search": (session) => read(session, search({ limit: 1 })),
      "collections:list": (session) => tree(session, { action: "list", container: [], kind: "collection" }),
      "collections:get": (session) => tree(session, { action: "describe", path: ["orders"], kind: "collection" }),
      "aliases:list": (session) => tree(session, { action: "list", container: [], kind: "alias" }),
      "presets:list": (session) => tree(session, { action: "list", container: [], kind: "preset" }),
      "stopwords:list": (session) => tree(session, { action: "list", container: [], kind: "stopwords" }),
      "analytics/rules:list": (session) => tree(session, { action: "list", container: [], kind: "analytics_rule" }),
      ...(IS_OLD
        ? {}
        : {
            "synonym_sets:list": (session: Loose) =>
              tree(session, { action: "list", container: [], kind: "synonym_set" }),
            "curation_sets:list": (session: Loose) =>
              tree(session, { action: "list", container: [], kind: "curation_set" }),
          }),
    };
    for (const [action, call] of Object.entries(calls)) {
      /* oxlint-disable no-await-in-loop -- one key after the other. */
      const session = await open(connectionOf(input.keys[`without ${action}`]));
      must((await refusal(call(session))).includes(`that needs the action ${action}.`), action);
      for (const [other, rest] of Object.entries(calls)) if (other !== action) await rest(session);
      await impl.close(session);
      /* oxlint-enable no-await-in-loop */
    }
    for (const [action, missing] of [
      ["stats.json:list", "searches"],
      ["metrics.json:list", "memory"],
      ["debug:list", undefined],
    ] as const) {
      /* oxlint-disable no-await-in-loop -- as above. */
      const session = await open(connectionOf(input.keys[`without ${action}`]));
      const overview = await panel(session, "overview");
      if (missing === undefined) equal(overview.version, "N/A");
      else must(!overview.metrics.some(({ id }: Loose) => id === missing), `${missing} is told`);
      await impl.close(session);
      /* oxlint-enable no-await-in-loop */
    }
    if (IS_OLD) {
      for (const [action, part] of [
        ["synonyms:get", 1],
        ["overrides:get", 2],
      ] as const) {
        /* oxlint-disable no-await-in-loop -- as above. */
        const session = await open(connectionOf(input.keys[`without ${action}`]));
        const { parts } = note(await impl.objects.source(session, { path: ["shop"], kind: "collection" }, context()));
        must(parts[part].unavailable?.includes(`that needs the action ${action}.`), action);
        await impl.close(session);
        /* oxlint-enable no-await-in-loop */
      }
    }
  });

  await check("a cancel and a close end what is out", async () => {
    const session = await open(connectionOf());
    const run = refusal(read(session, search({}), { limit: 501, offset: 0 }, "r"));
    equal(await impl.console.cancel(session, { runId: "r" }, context()), { cancelled: true });
    must((await run).includes("cancelled"), "it was not cancelled");
    const closed = refusal(read(session, search({})));
    await impl.close(session);
    must((await closed).includes("closed"), "it was not closed");
  });

  if (input.listener === undefined) console.log("      no image for the service in the place of a model: not tried");
  else {
    await check("no text of a search reaches the model of another service, and its key is not shown", async () => {
      const heard = () =>
        JSON.parse(
          execFileSync(
            "docker",
            [
              ...["exec", input.listener as string, "node", "-e"],
              "fetch('http://127.0.0.1:9100/seen').then((r) => r.text()).then((t) => process.stdout.write(t))",
            ],
            { encoding: "utf8" },
          ),
        ) as readonly unknown[];
      const modelKey = "sk-key-of-the-model-0001";
      const model = { model_name: "openai/m", api_key: modelKey, url: "http://127.0.0.1:9100" };
      const made = await elsewhere("POST", "/collections", {
        name: "remote",
        fields: [
          { name: "name", type: "string" },
          { name: "vec", type: "float[]", embed: { from: ["name"], model_config: model } },
        ],
      });
      try {
        must(made.name === "remote", JSON.stringify(made));
        await elsewhere("POST", "/collections/remote/documents", { id: "1", name: `thing under ${runtime}` });
        // The server keeps what the service said of a text, so each run writes one of its own.
        must(heard().length > 0, "the service was not asked while the document was written");
        const asking: readonly object[] = [
          { q: "secret", query_by: "vec" },
          { q: "secret", query_by: "name,vec" },
          { q: "secret", query_by: "vec", prefix: false },
          { q: "secret", query_by: "*", prefix: false },
          { q: "secret", query_by: "name", vector_query: "vec:([], k: 5)" },
          { vector_query: "vec:([], queries: [secret one, secret two])" },
        ];
        for (const members of asking) {
          // oxlint-disable-next-line no-await-in-loop -- one search after the other, so the one that asks is known.
          const said = await read(handle, search({ ...members, exclude_fields: "vec" }, "remote")).then(
            ({ rows }) => `${rows.length} rows`,
            ({ message }: Error) => note(message),
          );
          console.log(`      ${JSON.stringify(members)}: ${said}`);
          equal(heard(), []);
        }
        equal((await read(handle, search({ q: "thing", query_by: "name" }, "remote"))).rows.length, 1);
        equal(heard(), []);
        const { parts } = note(await impl.objects.source(handle, { path: ["remote"], kind: "collection" }, context()));
        must(
          !parts[0].text.includes(modelKey.slice(0, 6)) && parts[0].text.includes('"not shown"'),
          "the key is shown",
        );
        const { detail } = await tree(handle, { action: "describe", path: ["remote"], kind: "collection" });
        equal(detail.columns.at(-1).type, "float[4], embedded by openai/m");
      } finally {
        await elsewhere("DELETE", "/collections/remote");
      }
    });
  }

  await check("nothing on the server was changed by it", async () => {
    equal(await everything(), before);
  });
}

if (input.mode === "keyed") await checkAll();

await check("no key is in anything that was told", async () => {
  const told = seen.join("\n");
  for (const [name, key] of Object.entries({ admin: input.admin, ...input.keys })) {
    must(!told.includes(key), `the key ${name} is told`);
  }
  await impl.close(handle);
});

console.log(
  `${failed === 0 ? "PASSED" : "FAILED"}  Typesense ${input.version} (${input.mode}) under ${runtime}: ${passed} passed, ${failed} failed`,
);
process.exit(failed === 0 ? 0 : 1);
