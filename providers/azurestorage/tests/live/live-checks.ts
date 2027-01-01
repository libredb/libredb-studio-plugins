/**
 * The live check's own checks: the package's built bundle against both servers, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * The server without TLS is reached through a proxy of this file, which notes each request and can hold an answer
 * back. Its one argument is a JSON file (azurestorage-live.ts writes it). It prints one line for each check, never a
 * secret, and exits with 1 when one failed.
 */
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface Input {
  readonly bundle: string;
  readonly plain: { readonly port: number };
  readonly secure: { readonly port: number; readonly ca: string };
  readonly seeded: {
    readonly many: number;
    readonly peeked: number;
    readonly messages: readonly (readonly [string, string?])[];
    readonly oddNames: readonly string[];
  };
  readonly key: string;
  readonly wrongKey: string;
  readonly token: string;
  readonly oldToken: string;
  readonly sas: Readonly<Record<string, string>>;
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { seeded, sas } = input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;
const functions = record.functions.azurestorage;

const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
/** Everything the package answered or refused, to look for secrets in. */
const seen: string[] = [];
let failed = 0;
let passed = 0;

/** The ports of the proxy: free ones in the order of the services, beside those of the servers. */
const PROXY_PORT = 28_570;
const asked: string[] = [];
let held: { readonly came: () => void; readonly gone: () => void } | undefined;

/** Sends each request on to the port that is written here, whatever the client names. */
const proxies: readonly Server[] = [0, 1, 2].map((service) =>
  createServer((incoming, outgoing) => {
    const { method, url, headers } = incoming;
    asked.push(`${method} ${url}`);
    if (held !== undefined) {
      outgoing.once("close", held.gone);
      held.came();
      return;
    }
    const onward = httpRequest(
      { host: "127.0.0.1", port: input.plain.port + service, method, path: url, headers },
      (answer) => {
        outgoing.writeHead(answer.statusCode ?? 502, answer.rawHeaders);
        answer.pipe(outgoing);
      },
    );
    onward.on("error", () => outgoing.destroy());
    outgoing.on("close", () => onward.destroy());
    incoming.pipe(onward);
  }),
);
await Promise.all(
  proxies.map((proxy, at) => new Promise<void>((done) => proxy.listen(PROXY_PORT + at, "127.0.0.1", done))),
);

const socketEgress = {
  lookup: () => (host: string, options: Loose, callback: Loose) => resolve(host, options, callback),
};
const context = () => ({
  deadline: Date.now() + 60_000,
  signal: AbortSignal.timeout(60_000),
  env: { get: () => undefined },
  socketEgress,
});

/** Opens a connection, and answers all that an open answers. */
async function opened(fields: object = {}, tls?: object, port = PROXY_PORT): Promise<Loose> {
  return impl.open({
    ...context(),
    engine: "azurestorage",
    connectionId: "live",
    connection: { host: "localhost", port, password: input.key, ...fields },
    ...(tls === undefined ? {} : { tls }),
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
  });
}
const withSas = (name: string, database?: string): Promise<Loose> =>
  opened({ authMethod: "sas", password: sas[name], ...(database === undefined ? {} : { database }) });
const TRUSTED = { mode: "verify-full", caCert: input.secure.ca };
const secure = (fields: object = {}, tls: object = TRUSTED): Promise<Loose> => opened(fields, tls, input.secure.port);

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

const says = async (work: Promise<unknown>, ...parts: string[]): Promise<void> => {
  const sentence = await refusal(work);
  for (const part of parts) must(sentence.includes(part), `"${part}" is not in "${sentence}"`);
};

interface Read {
  readonly columns: string[];
  readonly rows: Record<string, unknown>[];
  readonly warnings: string[];
}

/** Runs a read and takes every row of its page. */
async function read(handle: Loose, request: object | string, page: object = { unlimited: true }, runId?: string) {
  const statement = typeof request === "string" ? request : JSON.stringify(request);
  const answer = await impl.console.execute(handle, { statement, page, runId }, context());
  const [result] = answer.results;
  const columns: string[] = result.columns.map(({ name }: Loose) => name);
  const rows: unknown[][] = [];
  let end: Loose;
  try {
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- one pull after another, as the host asks.
      const batch = await result.next({ maxRows: 1_000, maxBytes: 1_000_000, measure: () => 100 });
      columns.push(...(batch.newColumns ?? []).map(({ name }: Loose) => name));
      rows.push(...batch.rows);
      done = batch.done;
    }
  } finally {
    end = await result.close();
  }
  const warnings: string[] = [...answer.warnings, ...(end?.warnings ?? [])].map(({ message }: Loose) => message);
  const named = rows.map((row) =>
    Object.fromEntries(columns.map((name, at) => [name, row[at]] as const).filter(([, cell]) => cell !== undefined)),
  );
  return note({ columns, rows: named, warnings }) as Read;
}

/** The rows of a read by pages of 500, as the editor asks for them: one row more, which tells of a next page. */
async function pages(handle: Loose, request: object): Promise<Record<string, unknown>[]> {
  const all: Record<string, unknown>[] = [];
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- a page goes on from the one before it.
    const { rows } = await read(handle, request, { limit: 501, offset: all.length });
    all.push(...rows.slice(0, 500));
    if (rows.length < 501) return all;
  }
}

const tree = async (handle: Loose, request: object) => note(await impl.objects.tree(handle, request, context()));
const source = async (handle: Loose, kind: string, name: string) =>
  note(await impl.objects.source(handle, { kind, path: [name] }, context()));
const content = async (handle: Loose, request: object) =>
  impl.objects.content(handle, { kind: "blob", ...request }, context());

/** Every key below a prefix, level by level, as the Keys panel walks. */
async function walk(handle: Loose, pattern: string, count = 500): Promise<string[]> {
  const found: string[] = [];
  let cursor = "0";
  do {
    const request = { cursor, pattern, count, level: true };
    // oxlint-disable-next-line no-await-in-loop -- a page goes on from the one before it.
    const answer = note(await impl.objects.keyScan(handle, request, context())) as Loose;
    found.push(...answer.keys);
    // oxlint-disable-next-line no-await-in-loop -- one level after another.
    for (const prefix of answer.prefixes) found.push(...(await walk(handle, prefix, count)));
    cursor = answer.cursor;
  } while (cursor !== "0");
  return found;
}

/** The bytes of a blob, in ranges of 2 MiB, as a saved file takes them. */
async function saved(handle: Loose, path: string): Promise<Buffer> {
  const stat = note(await content(handle, { action: "stat", path: [path] })) as Loose;
  const parts: Buffer[] = [];
  for (let offset = 0; offset < stat.size; offset += 2_097_152) {
    const length = Math.min(2_097_152, stat.size - offset);
    const range = { action: "read", path: [path], revision: stat.revision, size: stat.size, offset, length };
    // oxlint-disable-next-line no-await-in-loop -- one range after another, as the host asks.
    parts.push(Buffer.from((await content(handle, range)).bytes));
  }
  return Buffer.concat(parts);
}

console.log(`\n${runtime}`);
const { handle: main, serverVersion } = await opened();

await check("the server by its own name, health and the overview", async () => {
  equal(serverVersion, "Azurite 3.38.0");
  const health = note(await impl.health(main, context())) as Loose;
  equal(health.description, "Azurite 3.38.0");
  const { overview } = note(await impl.monitoring.panel(main, { panel: "overview" }, context())) as Loose;
  const figures = Object.fromEntries(overview.metrics.map(({ id, value }: Loose) => [id, value]));
  equal([figures.containers, figures.tables, figures.queues, figures.kind], [7, 4, 3, "StorageV2"]);
});

await check("the tree with its three kinds, what each object states, and the columns of a table", async () => {
  const { counts } = await tree(main, { action: "count", container: [] });
  equal([counts.container.count, counts.table.count, counts.queue.count], [7, 4, 3]);
  const { objects } = await tree(main, { action: "list", container: [], kind: "container" });
  must(
    objects.some(({ name }: Loose) => name === "$web"),
    "$web is missing",
  );
  const { detail } = await tree(main, { action: "describe", kind: "table", path: ["types"] });
  const types = Object.fromEntries(detail.columns.map(({ name, type }: Loose) => [name, type]));
  equal([types.PartitionKey, types.i64, types.s, types.dt], ["string", "int64", "number | string", "datetime"]);
  const empty = await tree(main, { action: "describe", kind: "table", path: ["emptytable"] });
  equal(empty.detail.columns.length, 3);
  must(JSON.stringify(await source(main, "container", "trial")).includes("data-team"), "no metadata of a container");
  must(JSON.stringify(await source(main, "queue", "jobs")).includes("approximate_messages"), "no count of a queue");
  must(JSON.stringify(await source(main, "blob", "trial/cold.txt")).includes("archived"), "nothing of the archive");
});

await check("each type of an entity, and keys with every sign", async () => {
  const { rows } = await read(main, { entities: { table: "types" } });
  const all = rows.find(({ RowKey }) => RowKey === "all")!;
  equal([all.i64, all.i64s, all.dw, all.nan, all.inf], ["9223372036854775807", 12, 5, "NaN", "-Infinity"]);
  equal([all.dt, all.g, all.bin, all.b, all.empty].length, 5);
  equal(all.dt, "2026-12-31T23:59:59.1234567Z");
  const odd = await read(main, { entities: { table: "types", filter: "PartitionKey eq 'it''s'" } });
  equal([odd.rows.length, odd.rows[0]?.RowKey], [1, "ü 日本 %"]);
  const proto = rows.find(({ RowKey }) => RowKey === "proto")!;
  equal(proto["@x"], "at");
});

await check(`${seeded.many} entities by pages and as one read`, async () => {
  const request = { entities: { table: "orders" } };
  const byPages = await pages(main, request);
  equal(new Set(byPages.map(({ RowKey }) => RowKey)).size, seeded.many);
  equal(byPages.length, seeded.many);
  equal((await read(main, request)).rows, byPages);
  const some = await read(main, {
    entities: { table: "orders", filter: "PartitionKey eq 'eu'", select: ["RowKey"], limit: 7 },
  });
  equal([some.rows.length, some.columns.includes("amount")], [7, false]);
  const none = await read(main, { entities: { table: "orders", filter: "amount eq '5'" } });
  equal(none.rows, []);
  must(
    none.warnings.some((each) => each.startsWith("No entity matches.")),
    "nothing was said of an empty answer",
  );
});

await check(`${seeded.many} blobs by pages and as one read, and what include brings`, async () => {
  const request = { blobs: { container: "many" } };
  const byPages = await pages(main, request);
  equal(new Set(byPages.map(({ name }) => name)).size, seeded.many);
  equal((await read(main, request)).rows, byPages);
  const level = await read(main, { blobs: { container: "trial", delimiter: "/" } });
  equal(
    level.rows.filter(({ kind }) => kind === "folder").map(({ name }) => name),
    ["a/"],
  );
  const more = { container: "trial", prefix: "top", include: ["snapshots", "metadata"] };
  equal((await read(main, { blobs: more })).rows.length, 2);
});

await check("each odd name is found in the Keys panel, opened and saved", async () => {
  for (const count of [1, 3, 500]) {
    // oxlint-disable-next-line no-await-in-loop -- one size of a page after another.
    const found = (await walk(main, "odd/", count)).map((path) => path.slice("odd/".length));
    equal(found.toSorted(), [...seeded.oddNames].toSorted());
  }
  for (const name of seeded.oddNames) {
    /* oxlint-disable no-await-in-loop -- one after another, so a failure names its own. */
    equal((await saved(main, `odd/${name}`)).toString("utf8"), name);
    must(JSON.stringify(await source(main, "blob", `odd/${name}`)).includes("Preview"), `no preview of ${name}`);
    const versions = functions.azureRowAction([`odd/${name}`], "versions", { kind: "blob", readOnly: true });
    must(
      (await read(main, versions)).rows.some((row) => row.name === name),
      `${name} is not listed`,
    );
    /* oxlint-enable no-await-in-loop */
  }
});

await check("a blob of 5 MiB, an empty one and a packed one are saved as they are stored", async () => {
  const big = await saved(main, "trial/big.bin");
  equal([big.length, big.every((byte) => byte === 7)], [5 * 1_048_576, true]);
  equal((await saved(main, "trial/empty.bin")).length, 0);
  equal((await saved(main, "trial/packed.txt")).subarray(0, 2).toString("hex"), "1f8b");
  const archived = note(await content(main, { action: "stat", path: ["trial/cold.txt"] })) as Loose;
  must(archived.unavailable.includes("archived"), "an archived blob can be saved");
});

await check(`${seeded.peeked} peeks, and what the messages hold`, async () => {
  const { rows } = await read(main, functions.azureRowAction(["jobs"], "peek", { kind: "queue", readOnly: true }));
  equal(
    rows.map(({ text, decoded }) => [text, decoded ?? null]),
    seeded.messages.map(([text, decoded]) => [text, decoded ?? null]),
  );
  for (let at = 0; at < seeded.peeked; at += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one peek after another, as a person presses the button.
    const peeked = await read(main, { messages: { queue: "poison" } });
    equal(
      peeked.rows.map(({ text, times_taken: taken }) => [text, taken]),
      Array.from({ length: 32 }, (_, number) => [`m${number}`, 0]),
    );
  }
});

await check("a SAS of the account, and the cautions of each", async () => {
  const ids = async (handle: Loose) =>
    (note(await impl.testConnection.check(handle, context())) as Loose).cautions.map(({ id }: Loose) => id);
  const { handle: whole } = await withSas("whole");
  equal((await pages(whole, { entities: { table: "orders" } })).length, seeded.many);
  equal(await ids(whole), []);
  equal(await ids((await withSas("writing")).handle), ["sas-writes", "sas-ends"]);
  const { handle: some } = await withSas("blobsAlone");
  equal(await ids(some), ["service-refused"]);
  const { counts } = await tree(some, { action: "count", container: [] });
  must("unavailable" in counts.queue, "queues are counted without a right to them");
  await says(read(some, { entities: { table: "orders" } }), "not for tables");
  equal(await ids(main), ["whole-account"]);
});

await check("a SAS of one container, one table, one queue and one range of keys", async () => {
  await says(withSas("container"), "Only this resource");
  const { handle: container } = await withSas("container", "containers/trial");
  must((await walk(container, "trial/")).includes("trial/a/b/2.json"), "a blob is missing");
  equal((await saved(container, "trial/a/1.csv")).length, 17);
  await says(read(container, { blobs: { container: "many" } }), "alone");
  const { handle: table } = await withSas("table", "tables/orders");
  equal((await pages(table, { entities: { table: "orders" } })).length, seeded.many);
  const { handle: queue } = await withSas("queue", "queues/jobs");
  equal((await read(queue, { messages: { queue: "jobs" } })).rows.length, seeded.messages.length);
  const { handle: range } = await withSas("range", "tables/orders");
  // The emulator answers with the whole table: it reads no range out of a SAS.
  const part = await read(range, { entities: { table: "orders" } });
  must(
    part.warnings.some((each) => each.includes("range of keys")),
    "nothing was said of the range",
  );
});

await check("TLS with a key and with an access token, and never without its check", async () => {
  const { handle: byKey } = await secure();
  equal((await read(byKey, { messages: { queue: "jobs" } })).rows.length, seeded.messages.length);
  const { handle: byToken } = await secure({ authMethod: "token", password: input.token });
  equal((await pages(byToken, { entities: { table: "orders" } })).length, seeded.many);
  equal((await saved(byToken, "trial/a/1.csv")).length, 17);
  await says(secure({ authMethod: "token", password: input.oldToken }), "token");
  await says(secure({}, { mode: "verify-system" }), "under SSL / TLS");
  await says(opened({}, undefined, input.secure.port), "choose an SSL mode");
  await says(opened({}, { mode: "require" }, input.plain.port), "answers without TLS");
  await says(opened({ authMethod: "token", password: input.token }), "sent over TLS alone");
});

await check("what the server refuses, in a sentence that helps", async () => {
  await says(opened({ password: input.wrongKey }), "key");
  await says(withSas("readAlone"), "may not", "permission l");
  await says(read(main, { entities: { table: "nothere" } }), "nothere");
  await says(read(main, { blobs: { container: "nothere" } }), "nothere");
  await says(read(main, { messages: { queue: "nothere" } }), "nothere");
  await says(read(main, { entities: { table: "orders", filter: "amount ==" } }), "single quotes");
  await says(read(main, { messages: { queue: "jobs", limit: 33 } }), "at most 32");
  const gone = note(await content(main, { action: "stat", path: ["trial/nothere"] })) as Loose;
  must(gone.unavailable !== undefined, "a blob that is not there can be saved");
});

await check("a cancel ends the request at the server", async () => {
  const came = Promise.withResolvers<void>();
  const gone = Promise.withResolvers<void>();
  held = { came: came.resolve, gone: gone.resolve };
  const run = refusal(read(main, { entities: { table: "orders" } }, { limit: 501, offset: 0 }, "run-1"));
  await came.promise;
  equal(await impl.console.cancel(main, { runId: "run-1" }, context()), { cancelled: true });
  must((await run).includes("cancelled"), "the run ended in another way");
  await gone.promise;
  held = undefined;
});

await check("every request read, and each of messages was a peek", async () => {
  const writes = asked.filter((each) => !/^(?:GET|HEAD) /.test(each));
  equal(writes, []);
  const messages = asked.filter((each) => /\/[^/?]+\/[^/?]+\/messages/i.test(each));
  must(messages.length > seeded.peeked, "the proxy saw no peek");
  const PEEK =
    /^GET \/devstoreaccount1\/[a-z0-9-]+\/messages\?peekonly=true&numofmessages=(?:[1-9]|[12]\d|3[0-2])(?:&sv=.*)?$/;
  equal(
    messages.filter((each) => !PEEK.test(each)),
    [],
  );
});

await check("no secret in anything the package answered", async () => {
  const signatures = Object.values(sas).map((each) => new URLSearchParams(each).get("sig") ?? "");
  const escaped = signatures.map(encodeURIComponent);
  const small = escaped.map((each) => each.replaceAll(/%../g, (sign) => sign.toLowerCase()));
  const secrets = [input.key, input.wrongKey, input.token, input.oldToken, ...signatures, ...escaped, ...small];
  const all = seen.join("\n");
  equal(secrets.filter((secret) => secret.length < 16 || all.includes(secret)).length, 0);
});

await impl.close(main, context());
await check("a closed connection answers nothing more", async () => {
  await says(read(main, { messages: { queue: "jobs" } }), "closed");
});

for (const proxy of proxies) {
  proxy.close();
  proxy.closeAllConnections();
}
console.log(`${runtime}: ${passed} passed, ${failed} failed, ${asked.length} requests through the proxy`);
process.exit(failed === 0 ? 0 : 1);
