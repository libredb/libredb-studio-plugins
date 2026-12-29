/**
 * The live check's own checks: the package's built bundle against a real server, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (meilisearch-live.ts writes it) with the bundle's path, the server and its keys. It
 * prints one line for each check, never a key, and exits with 1 when one failed.
 */
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface Input {
  readonly bundle: string;
  readonly version: string;
  readonly mode: "keyed" | "tls" | "open";
  readonly port: number;
  readonly master: string;
  readonly ca?: string;
  readonly keys: Readonly<Record<string, string>>;
  readonly movies: number;
  readonly embedderValue: string;
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;
const functions = record.functions.meilisearch;
const SEEDED = ["empty", "movies", "nested", "remote", "types", "vectors"];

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

const connectionOf = (password = input.master, port = input.port) => ({ host: "127.0.0.1", port, password });
const tls = input.ca === undefined ? {} : { tls: { mode: "verify-full", caCert: input.ca } };

async function open(connection: object, refuseWrites = false, rest: object = tls): Promise<Loose> {
  const { handle, serverVersion } = await impl.open({
    ...context(),
    engine: "meilisearch",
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

/** Asks the server itself, as another client does. */
function elsewhere(method: string, path: string, body?: unknown): Promise<Loose> {
  return new Promise((answer, fail) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const headers = {
      ...(input.master === "" ? {} : { authorization: `Bearer ${input.master}` }),
      ...(text === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(text) }),
    };
    const send = input.ca === undefined ? httpRequest : httpsRequest;
    const sent = send({ host: "127.0.0.1", port: input.port, method, path, headers, ca: input.ca }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => answer(JSON.parse(Buffer.concat(chunks).toString("utf8") || "null")));
      response.on("error", fail);
    });
    sent.on("error", fail);
    sent.end(text);
  });
}

const pause = (ms: number) => new Promise<void>((resume) => setTimeout(resume, ms));

/** Waits for the end of the task `written` names, and answers it. */
async function ended(written: Promise<Loose>): Promise<Loose> {
  const { taskUid } = await written;
  for (;;) {
    /* oxlint-disable no-await-in-loop -- one look after another, until the task is over. */
    const task = await elsewhere("GET", `/tasks/${taskUid}`);
    if (task.status !== "enqueued" && task.status !== "processing") return task;
    await pause(5);
    /* oxlint-enable no-await-in-loop */
  }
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

const search = (members: object, index = "movies") => ({ search: { index, ...members } });
const documents = (members: object, index = "movies") => ({ documents: { index, ...members } });
const ids = (rows: readonly Record<string, unknown>[]) => rows.map(({ id }) => id);

/** Reads `request` page by page as Studio does, with `between` run behind each page. */
async function paged(handle: Loose, request: object, size: number, between = async () => {}): Promise<unknown[]> {
  const found: unknown[] = [];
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

let handle: Loose;
await check("the connection opens, and health names the version", async () => {
  handle = await open(connectionOf());
  const { description } = note(await impl.health(handle, context()));
  equal(description, `Meilisearch ${input.version}`);
  const { cautions } = note(await impl.testConnection.check(handle, context()));
  equal(
    cautions.map(({ id }: Loose) => id),
    input.mode === "open" ? ["no-key-asked"] : [],
  );
});
if (handle === undefined) process.exit(1);

if (input.mode === "tls") {
  await check("another authority and a plain request are refused", async () => {
    await refusal(open(connectionOf(), false, { tls: { mode: "verify-system" } }));
    await refusal(open(connectionOf(), false, { tls: { mode: "disable" } }));
    await impl.close(await open(connectionOf(), false, { tls: { mode: "require" } }));
  });
}

await check("a request with a page, a write and its delete", async () => {
  equal((await read(handle, functions.meilisearchTable(["movies"]))).rows.length, 50);
  const added = await read(handle, { add: { index: "movies", documents: [{ id: "one", title: "One" }] } });
  equal([added.rows[0]?.status, added.rows[0]?.received, added.rows[0]?.indexed], ["succeeded", 1, 1]);
  const updated = await read(handle, { update: { index: "movies", documents: [{ id: "one", year: 9 }] } });
  equal(updated.rows[0]?.status, "succeeded");
  const { rows } = await read(handle, documents({ ids: ["one", "none"] }));
  equal(rows, [{ id: "one", title: "One", year: 9 }]);
  const gone = await read(handle, { delete: { index: "movies", ids: ["one"] } });
  equal([gone.rows[0]?.status, gone.rows[0]?.provided, gone.rows[0]?.deleted], ["succeeded", 1, 1]);
});

/** Everything else, on the server whose keys differ. */
async function checkAll(): Promise<void> {
  await check("the tree lists what is there", async () => {
    equal((await tree(handle, { action: "count", container: [] })).counts, { index: { count: SEEDED.length } });
    const { objects } = await tree(handle, { action: "list", container: [], kind: "index" });
    equal(objects.map(({ name }: Loose) => name).toSorted(), SEEDED);
    const { details, truncated } = await tree(handle, { action: "describeMany", container: [], kind: "index" });
    equal([details.length, truncated], [SEEDED.length, undefined]);
  });

  await check("a description has the types of the first documents, the key and what may be filtered", async () => {
    const { detail } = await tree(handle, { action: "describe", path: ["types"], kind: "index" });
    const types = Object.fromEntries(detail.columns.map(({ name, type }: Loose) => [name, type]));
    equal(types, {
      ...{ key: "integer", big: "integer", most: "integer", least: "integer", half: "number", flag: "boolean" },
      ...{ none: "unknown", list: "array", deep: "object", text: "text", _geo: "geo", unseen: "text" },
    });
    equal(detail.columns.filter(({ isPrimary }: Loose) => isPrimary).length, 1);
    equal(detail.indexes, [{ name: "filterable", columns: ["big", "flag"], unique: false }]);
    const movie = (await tree(handle, { action: "describe", path: ["movies"], kind: "index" })).detail;
    equal(
      movie.indexes.map(({ name }: Loose) => name),
      ["filterable", "sortable"],
    );
  });

  await check("a source has three parts, and an embedder shows only the members on the list", async () => {
    const { parts } = note(await impl.objects.source(handle, { path: ["remote"], kind: "index" }, context()));
    equal(
      parts.map(({ id }: Loose) => id),
      ["index", "settings", "statistics"],
    );
    const { other } = JSON.parse(parts[1].text).embedders;
    equal([other.source, other.dimensions], ["rest", 3]);
    must(other["not shown"].includes("headers"), "what was left out is not named");
  });

  await check("both panels answer", async () => {
    const overview = await panel(handle, "overview");
    equal([overview.version, overview.tableCount], [input.version, SEEDED.length]);
    equal(
      overview.metrics.map(({ id }: Loose) => id),
      ["indexes", "documents", "used-size", "waiting-tasks", "running-tasks"],
    );
    const [first] = await panel(handle, "tables");
    equal([first.tableName, first.rowCount], ["movies", input.movies]);
  });

  await check("a value of every form is the cell it should be", async () => {
    const { rows, texts } = await read(handle, documents({ ids: [1] }, "types"));
    const [row = {}] = rows;
    equal([row.big, row.most, row.least], ["9007199254740993", "18446744073709551615", "-9223372036854775808"]);
    equal([row.half, row.flag, row.none, row.text], [0.1, true, null, "Every type"]);
    equal([row.list, row.deep], [[1, "9007199254740993"], { a: { b: "x" } }]);
    equal(texts, ["[1,9007199254740993]"]);
    must(!("unseen" in row), "a member the document lacks is a cell");
  });

  await check("a generated query names the fields of the tree", async () => {
    const { detail } = await tree(handle, { action: "describe", path: ["movies"], kind: "index" });
    const { rows } = await read(handle, functions.meilisearchSelect(["movies"], detail.columns));
    equal([rows.length, Object.keys(rows[0] ?? {}).toSorted()], [50, ["genre", "id", "n", "title", "year"]]);
  });

  await check("every page as Studio asks for it, the last to the end, and no document twice", async () => {
    for (const members of [{}, { filter: "n = 1", sort: ["year:asc"], fields: ["title", "id"] }, { offset: 1_500 }]) {
      // oxlint-disable-next-line no-await-in-loop -- one request after the other.
      const found = await paged(handle, documents(members), 700);
      const want = input.movies - ("offset" in members ? 1_500 : 0);
      equal([found.length, new Set(found).size], [want, want]);
    }
    equal((await read(handle, documents({}))).rows.length, input.movies);
    const hidden = await read(handle, documents({ fields: ["title"], limit: 600 }));
    equal([hidden.rows.length, Object.keys(hidden.rows[599] ?? {})], [600, ["title"]]);
    equal((await read(handle, documents({ fields: ["t"] }, "nested"))).rows, [{ t: "x" }, { t: "y" }]);
  });

  await check("a search with its page, its facets, its score and its highlight", async () => {
    const { rows, warnings } = await read(handle, search({ q: "river" }), { limit: 501, offset: 0 });
    equal(rows.length, 501);
    equal(warnings, [
      "This index answers no more than 1,000 hits to one search (maxTotalHits), and more may match. Narrow the search, or read with documents and a filter.",
    ]);
    equal((await paged(handle, search({ q: "river" }), 400)).length, 1_000);
    const [hit = {}] = (
      await read(handle, search({ q: "river 77", attributesToHighlight: ["title"], showRankingScore: true, limit: 1 }))
    ).rows;
    equal([hit.id, (hit._formatted as Loose).title], [77, "<em>River</em> <em>77</em>"]);
    must(typeof hit._rankingScore === "number", "no score");
    const facets = await read(handle, search({ facets: ["genre", "year"] }));
    const counts = facets.rows.filter(({ facet, count }) => facet === "genre" && count !== undefined);
    equal(counts.length, 4);
    equal(
      counts.map(({ count }) => count),
      counts.map(({ count }) => count as number).toSorted((left, right) => right - left),
    );
    equal(
      facets.rows.filter(({ min }) => min !== undefined),
      [{ facet: "year", min: 1_950, max: 2_019 }],
    );
    const near = search({ vector: [1, 0, 0], hybrid: { embedder: "mine", semanticRatio: 1 }, limit: 1 }, "vectors");
    equal((await read(handle, near)).rows[0]?.t, "near");
  });

  await check("tasks are listed with the details on the list, and the others are named", async () => {
    const { rows, warnings } = await read(handle, { tasks: { indexUids: ["remote"] } });
    equal(rows.length, 2);
    equal(warnings, ["Details that may hold a credential are not shown: embedders."]);
  });

  await check("what the server refuses is told in its words", async () => {
    must((await refusal(read(handle, search({ filter: "title = x" })))).includes("not filterable"), "no reason");
    equal(await refusal(read(handle, search({}, "nope"))), 'The index "nope" does not exist.');
    const add = (index: string, list: object[]) => ({ add: { index, documents: list } });
    equal(
      await refusal(read(handle, add("nope", [{ id: 1 }]))),
      'The index "nope" does not exist, and add would make it. Check the name. Nothing was written.',
    );
    equal(
      await refusal(read(handle, add("movies", [{ id: 7 }, { id: "7" }]))),
      "documents holds the id 7 twice. Name each document once. Nothing was written.",
    );
    const failing = await refusal(read(handle, add("empty", [{ a: 1 }])));
    must(/Nothing of it was stored \(task \d+\)\.$/.test(failing), failing);
    must(
      (await refusal(read(handle, { delete: { index: "movies", filter: "title = x" } }))).includes(
        "Nothing was deleted",
      ),
      "?",
    );
  });

  await check("a read-only connection sends no write", async () => {
    const closed = await open(connectionOf(), true);
    const before = await elsewhere("GET", "/tasks?limit=1");
    for (const write of [
      { add: { index: "movies", documents: [{ id: 1 }] } },
      { update: { index: "movies", documents: [{ id: 1 }] } },
      { delete: { index: "movies", ids: [1] } },
      { delete: { index: "movies", filter: "n = 1" } },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one write after the other.
      must((await refusal(read(closed, write))).startsWith("This connection is read-only"), "another refusal");
    }
    equal((await elsewhere("GET", "/tasks?limit=1")).total, before.total);
    equal((await read(closed, documents({ limit: 1 }))).rows.length, 1);
    await impl.close(closed);
  });

  await checkKeys();
  await checkFollowing();
  await checkStops();
}

/** Runs `work` on a connection with the key of this name. */
async function as(name: string, work: (session: Loose) => Promise<void>): Promise<void> {
  const session = await open(connectionOf(input.keys[name]));
  try {
    await work(session);
  } finally {
    await impl.close(session);
  }
}
const cautionsOf = async (session: Loose) =>
  note(await impl.testConnection.check(session, context())).cautions.map(({ id }: Loose) => id);

async function checkKeys(): Promise<void> {
  const one = { add: { index: "types", documents: [{ key: 50, text: "x" }] } };

  await check("a key for reading fills the tree and may not write", async () => {
    await as("reader", async (session) => {
      equal(await cautionsOf(session), []);
      equal((await tree(session, { action: "describe", path: ["types"], kind: "index" })).detail.indexes.length, 1);
      equal(await refusal(read(session, one)), "This key may not add documents to this index, or it has expired.");
    });
  });

  await check("a key of one index sees that one", async () => {
    await as("ofOne", async (session) => {
      const { objects } = await tree(session, { action: "list", container: [], kind: "index" });
      equal(
        objects.map(({ name }: Loose) => name),
        ["movies"],
      );
      equal(await cautionsOf(session), ["version-unknown"]);
      equal((await panel(session, "tables")).length, 1);
      await refusal(read(session, documents({ limit: 1 }, "types")));
    });
  });

  await check("a key and a token that may only search open, and say why the tree is empty", async () => {
    for (const name of ["searcher", "tenant"]) {
      // oxlint-disable-next-line no-await-in-loop -- one key after the other.
      await as(name, async (session) => {
        equal(await cautionsOf(session), ["version-unknown", "not-listed"]);
        const { rows } = await read(session, search({ q: "river", limit: 5 }));
        equal(rows.length, 5);
        if (name === "tenant")
          must(
            rows.every(({ genre }) => genre === "comedy"),
            "the token's filter was lost",
          );
        const { counts } = await tree(session, { action: "count", container: [] });
        equal(counts, { index: { unavailable: "This key may not list indexes. Name the index in the request." } });
      });
    }
  });

  await check("a wrong key, a late token and no key are told apart from a server that is away", async () => {
    const refused =
      "The server refused the API key: it is wrong or has expired, or it may neither list indexes nor search.";
    equal(await refusal(open(connectionOf("wrong-key-of-nobody-0000001"))), refused);
    equal(await refusal(open(connectionOf(input.keys.late))), refused);
    equal(await refusal(open(connectionOf(""))), "The server asks for an API key.");
  });

  await check(
    "a key that may not look at the index reads one answer, and its write says what it does not know",
    async () => {
      await as("noLook", async (session) => {
        equal((await read(session, documents({ limit: 500 }))).rows.length, 500);
        must((await refusal(read(session, documents({})))).includes("Write a limit of at most 500."), "no way out");
        const { rows, warnings } = await read(session, one);
        equal(rows[0]?.status, "succeeded");
        equal(warnings, ['This key may not look at indexes, so it is not known whether "types" was there before.']);
      });
      await as("noTasks", async (session) => {
        const { rows, warnings } = await read(session, { delete: { index: "types", ids: [50] } });
        equal(rows[0]?.status, "enqueued");
        must(warnings[0]?.startsWith("This key may not read tasks") === true, "no notice");
      });
      await as("documents", async () => {
        throw new Error("a key that may only read documents opened");
      }).catch((error: Error) => must(error.message.startsWith("The server refused the API key"), error.message));
    },
  );
}

let seed = 7;
const random = (below: number): number => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return seed % below;
};

async function checkFollowing(): Promise<void> {
  const path = "/indexes/follow/documents";
  const made = (id: number) => ({ id, g: random(3), n: 1 });
  const COUNT = 5_000;

  /** A writer between two parts, which names every document it touches. */
  const writers: Readonly<Record<string, (touch: (id: number) => number, last: number) => Promise<void>>> = {
    async deletes(touch, last) {
      const gone = Array.from({ length: 40 + random(200) }, () => touch(random(COUNT)));
      await ended(elsewhere("POST", `${path}/delete-batch`, [...gone, touch(last)]));
    },
    async "deletes and adds again"(touch, last) {
      const gone = [...new Set(Array.from({ length: 20 + random(200) }, () => touch(random(COUNT)))), touch(last)];
      await ended(elsewhere("POST", `${path}/delete-batch`, gone));
      await ended(elsewhere("POST", path, gone.filter(() => random(3) > 0).map(made)));
    },
    async "without a pause"(touch, last) {
      const gone = [...Array.from({ length: 60 }, () => touch(random(COUNT))), touch(last)];
      void elsewhere("POST", `${path}/delete-batch`, gone);
      void elsewhere("POST", path, gone.slice(0, 40).map(made));
      await pause(random(12));
    },
  };

  for (const [name, write] of Object.entries(writers)) {
    // oxlint-disable-next-line no-await-in-loop -- one writer after the other.
    await check(`no untouched document is left out or shown twice while another client ${name}`, async () => {
      for (const members of [{}, { sort: ["g:asc"] }, { filter: "n = 1" }]) {
        /* oxlint-disable no-await-in-loop -- one read after the other, on an index made new. */
        await ended(elsewhere("DELETE", "/indexes/follow"));
        await ended(elsewhere("POST", "/indexes", { uid: "follow", primaryKey: "id" }));
        const settings = { filterableAttributes: ["g", "n"], sortableAttributes: ["g"] };
        await ended(elsewhere("PATCH", "/indexes/follow/settings", settings));
        await ended(
          elsewhere(
            "POST",
            path,
            Array.from({ length: COUNT }, (_, id) => made(id)),
          ),
        );
        const touched = new Set<number>();
        const touch = (id: number) => (touched.add(id), id);
        const found = await paged(handle, documents(members, "follow"), 250, () => write(touch, random(COUNT)));
        /* oxlint-enable no-await-in-loop */
        const counts = new Map<unknown, number>();
        for (const id of found) counts.set(id, (counts.get(id) ?? 0) + 1);
        const wrong = Array.from({ length: COUNT }, (_, id) => id).filter(
          (id) => !touched.has(id) && counts.get(id) !== 1,
        );
        equal(wrong, []);
      }
      await ended(elsewhere("DELETE", "/indexes/follow"));
    });
  }
}

/** Relays to the server with 20 ms each way, so a stop can come before, during and after each step. */
async function relay(): Promise<{ readonly port: number; close(): void }> {
  const DELAY = 20;
  const open = new Set<Socket>();
  const pipe = (from: Socket, to: Socket): void => {
    open.add(from);
    from.on("data", (chunk) => setTimeout(() => to.writable && to.write(chunk), DELAY));
    from.on("end", () => setTimeout(() => to.end(), DELAY));
    from.on("error", () => to.destroy());
    from.on("close", () => setTimeout(() => to.destroy(), DELAY));
  };
  const server = createServer((near) => {
    const far = connect(input.port, "127.0.0.1");
    pipe(near, far);
    pipe(far, near);
  });
  await new Promise<void>((resume) => server.listen(0, "127.0.0.1", resume));
  return {
    port: (server.address() as AddressInfo).port,
    close() {
      server.close();
      for (const socket of open) socket.destroy();
    },
  };
}

async function checkStops(): Promise<void> {
  const orders: Readonly<Record<string, readonly ("cancel" | "abort")[]>> = {
    "cancel alone": ["cancel"],
    "abort, then cancel": ["abort", "cancel"],
    "cancel, then abort": ["cancel", "abort"],
    "abort alone": ["abort"],
  };
  const AFTER = [0, 5, 25, 45, 60, 90, 130, 200, 300, 500];
  const { port, close } = await relay();
  const far = await open(connectionOf(input.master, port));
  await ended(elsewhere("POST", "/indexes", { uid: "stops", primaryKey: "id" }));
  await ended(elsewhere("PATCH", "/indexes/stops/settings", { filterableAttributes: ["g"] }));
  let group = 0;

  for (const [name, order] of Object.entries(orders)) {
    // oxlint-disable-next-line no-await-in-loop -- one order after the other.
    await check(`what is said of a stopped write is what became of it: ${name}`, async () => {
      const told = new Map<string, number>();
      for (let round = 0; round < 20; round += 1) {
        /* oxlint-disable no-await-in-loop -- one write after the other, each judged by what is in the index then. */
        group += 1;
        const operation = (["add", "update", "delete"] as const)[round % 3] as "add" | "update" | "delete";
        const list = Array.from({ length: round % 2 === 0 ? 1 : 8_000 }, (_, at) => ({
          id: group * 10_000 + at,
          g: group,
          t: `alpha beta ${at}`,
        }));
        if (operation === "delete") await ended(elsewhere("POST", "/indexes/stops/documents", list));
        const write =
          operation === "delete"
            ? { delete: { index: "stops", filter: `g = ${group}` } }
            : { [operation]: { index: "stops", documents: list } };
        const gone = new AbortController();
        const runId = `run-${group}`;
        const statement = JSON.stringify(write);
        const outcome = impl.console
          .execute(far, { statement, page: { unlimited: true }, runId }, context(gone.signal))
          .then(
            () => "carried out",
            (error: Error) => error.message,
          );
        await pause(AFTER[Math.floor(round / 2)] as number);
        for (const step of order) {
          if (step === "cancel") await impl.console.cancel(far, { runId }, context());
          else gone.abort();
          await pause(2);
        }
        const said = await outcome;
        const { total } = await elsewhere("POST", "/indexes/stops/documents/fetch", {
          filter: `g = ${group}`,
          limit: 1,
        });
        const [none, all] = operation === "delete" ? [list.length, 0] : [0, list.length];
        const carriedOut = said === "carried out";
        must(carriedOut || /Nothing (?:was written|of it was stored|was deleted)\.$/.test(said), `told: ${said}`);
        equal([operation, said, total], [operation, said, carriedOut ? all : none]);
        const kind = carriedOut ? said : said.replaceAll(/\d+/g, "n");
        told.set(kind, (told.get(kind) ?? 0) + 1);
        /* oxlint-enable no-await-in-loop */
      }
      console.log(`      ${JSON.stringify(Object.fromEntries(told))}`);
    });
  }

  await check("a key that may not cancel is told what is not known", async () => {
    const session = await open(connectionOf(input.keys.noCancel, port));
    const list = Array.from({ length: 8_000 }, (_, at) => ({ id: 9_000_000 + at, g: 0, t: `x ${at}` }));
    const statement = JSON.stringify({ add: { index: "stops", documents: list } });
    const work = impl.console.execute(session, { statement, page: { unlimited: true }, runId: "no" }, context());
    const said = refusal(work);
    await pause(150);
    await impl.console.cancel(session, { runId: "no" }, context());
    must(/may not cancel tasks|may still be carried out/.test(await said), await said);
    await impl.close(session);
  });
  await impl.close(far);
  close();
  await ended(elsewhere("DELETE", "/indexes/stops"));
}

if (input.mode === "keyed") await checkAll();

await check("no answer and no refusal held a key", async () => {
  const secrets = [input.master, input.embedderValue, ...Object.values(input.keys)].filter((secret) => secret !== "");
  for (const text of seen) for (const secret of secrets) must(!text.includes(secret), "a key was shown");
});
await impl.close(handle);
console.log(`${input.version} ${input.mode} on ${runtime}: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
