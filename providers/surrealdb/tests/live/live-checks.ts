/**
 * The live check's own checks: the package's built bundle against a real server, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (surrealdb-live.ts writes it) with the bundle's path, the server and the texts. It
 * prints one line for each check, never a password, and exits with 1 when one failed. What a text changed and what a
 * stopped one came to is read from the server itself, never from what the package says.
 */
import { execFileSync } from "node:child_process";
import { lookup as resolve } from "node:dns";
import { readdirSync, readFileSync } from "node:fs";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface Input {
  readonly bundle: string;
  readonly version: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly container: string;
  readonly listener: string;
  /** Texts a read-only connection runs, and texts it refuses. */
  readonly reads: readonly string[];
  readonly refused: readonly string[];
  readonly attempted: string;
  readonly lookedAt: string;
  /** How often each kind of statement is stopped in each order. */
  readonly stops: number;
  /** How many records the large table has. */
  readonly records: number;
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const only = process.argv[3];
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;
const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
const hasBlock = Number(input.version.split(".")[0]) >= 4;
/** Everything the package answered or refused, to look for the password in. */
const seen: string[] = [];
let [passed, failed] = [0, 0];

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const socketEgress = {
  lookup: () => (host: string, options: Loose, callback: Loose) => resolve(host, options, callback),
};
const context = (signal: AbortSignal = AbortSignal.timeout(120_000), ms = 120_000) => ({
  deadline: Date.now() + ms,
  signal,
  env: { get: () => undefined },
  socketEgress,
});

async function open({ port = input.port, readOnly = false, ...fields }: Loose = {}): Promise<Loose> {
  const { handle } = await impl.open({
    ...context(),
    engine: "surrealdb",
    connectionId: "live",
    connection: {
      host: "127.0.0.1",
      port,
      user: input.user,
      password: input.password,
      database: "t",
      schema: "t",
      ...fields,
    },
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: {
      readOnly,
      sendsStatements: true,
      allowExternalFileAccess: false,
      refuseWrites: readOnly,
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
  if (only !== undefined && !name.includes(only)) return;
  try {
    const said = await work();
    passed += 1;
    console.log(`ok    ${name}${typeof said === "string" ? `: ${said}` : ""}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name}: ${(error as Error).message}`);
  }
}

async function refusal(work: Promise<unknown>): Promise<Error> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown as Error,
  );
  if (error === undefined) throw new Error("nothing was refused");
  seen.push(JSON.stringify([error.message, error.stack, String(error.cause)]));
  return error;
}

const LIMIT = { maxRows: 1_000, maxBytes: 1_048_576, measure: () => 1 };

/** Runs a text and reads every result, the rows of the first 1,000 kept. */
async function run(
  handle: Loose,
  statement: string,
  { page = { unlimited: true } as object, runId = undefined as string | undefined, ctx = context() } = {},
): Promise<Loose> {
  const answer = await impl.console.execute(handle, { statement, page, runId }, ctx);
  const results: Loose[] = [];
  /* oxlint-disable no-await-in-loop -- one pull after another, as the host asks. */
  for (const source of answer.results) {
    const rows: unknown[][] = [];
    let [count, done] = [0, false];
    while (!done) {
      const batch = await source.next(LIMIT);
      count += batch.rows.length;
      if (rows.length < 1_000) rows.push(...batch.rows);
      done = batch.done;
    }
    await source.close();
    results.push({ columns: source.columns.map((column: Loose) => column.name), rows, count });
  }
  /* oxlint-enable no-await-in-loop */
  if (results.every(({ count }) => count < 100)) {
    seen.push(
      JSON.stringify([results.map(({ rows }) => rows), answer.warnings], (_, value) =>
        typeof value === "bigint" ? String(value) : value,
      ),
    );
  }
  return { ...results[0], results, warnings: answer.warnings };
}

/** Statements of the check itself, to look at what the package left behind. */
async function ask(text: string): Promise<Loose[]> {
  const response = await fetch(`http://127.0.0.1:${input.port}/sql`, {
    method: "POST",
    headers: { authorization: `Basic ${btoa(`${input.user}:${input.password}`)}`, accept: "application/json" },
    body: text,
  });
  const answer = (await response.json()) as Loose;
  if (!Array.isArray(answer)) throw new Error(`${text.slice(0, 100)} answered ${JSON.stringify(answer).slice(0, 300)}`);
  return answer;
}

async function did(text: string): Promise<Loose[]> {
  const answers = await ask(text);
  const wrong = answers.find(({ status }) => status !== "OK");
  if (wrong !== undefined) throw new Error(`${text.slice(0, 100)} answered ${JSON.stringify(wrong).slice(0, 300)}`);
  return answers.map(({ result }) => result);
}

const MOVING = new Set(["time", "system", "nodes"]);
/** Everything a text could change, without what moves by itself, and the requests the listener noted. */
async function stateOf(): Promise<string> {
  const server = JSON.stringify(await ask(input.lookedAt), (key, value) => (MOVING.has(key) ? undefined : value));
  const requests = execFileSync("docker", ["logs", input.listener], { encoding: "utf8" }).split("REQUEST").length - 1;
  return `${server} ${requests}`;
}

const controlGroup = (): string => {
  const id = execFileSync("docker", ["inspect", "-f", "{{.Id}}", input.container], { encoding: "utf8" }).trim();
  const find = (folder: string, depth: number): string | undefined => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(folder, entry.name);
      if (entry.name.includes(id)) return path;
      const deeper = depth > 0 ? find(path, depth - 1) : undefined;
      if (deeper !== undefined) return deeper;
    }
    return undefined;
  };
  const found = find("/sys/fs/cgroup", 6);
  if (found === undefined) throw new Error("the server's control group is not there");
  return found;
};
const group = controlGroup();
const processorMs = (): number =>
  Number(/usage_usec (\d+)/.exec(readFileSync(join(group, "cpu.stat"), "utf8"))?.[1]) / 1_000;

/** How long it takes until the server uses next to no processor time for a tenth of a second. */
async function rest(mostMs: number): Promise<number> {
  const started = performance.now();
  while (performance.now() - started < mostMs) {
    const before = processorMs();
    // oxlint-disable-next-line no-await-in-loop -- one sample after the other.
    await pause(100);
    if (processorMs() - before < 15) return Math.max(0, Math.round(performance.now() - started - 100));
  }
  throw new Error(`the server was not at rest after ${mostMs} ms`);
}

const DELAY_MS = 20;
/** A way to the server that takes 20 ms in each direction; `swallows` keeps back what ends a call. */
async function farAway(swallows = false): Promise<{ port: number; close(): void }> {
  const sockets = new Set<Socket>();
  const relay = createServer((near) => {
    const far = connect(input.port, "127.0.0.1");
    for (const socket of [near, far]) {
      socket.setNoDelay(true);
      socket.on("error", () => undefined);
      sockets.add(socket);
    }
    const pipe = (from: Socket, to: Socket, ends: boolean): void => {
      from.on("data", (bytes) => {
        // A frame of thirteen bytes whose type is 3 ends one stream of HTTP/2.
        if (ends && swallows && bytes.length === 13 && bytes[3] === 3) return;
        setTimeout(() => to.destroyed || to.write(bytes), DELAY_MS);
      });
      from.on("close", () => setTimeout(() => to.destroy(), DELAY_MS));
    };
    pipe(near, far, true);
    pipe(far, near, false);
  });
  await new Promise<void>((done) => relay.listen(0, "127.0.0.1", done));
  return {
    port: (relay.address() as AddressInfo).port,
    close: () => {
      relay.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

console.log(`SurrealDB ${input.version} with ${runtime}`);
await did(input.attempted);
const writing = await open();
const reading = await open({ readOnly: true });

await check("the open states the server's version", async () => {
  equal(reading.version.text, input.version);
  equal(reading.readOnlyBlock, hasBlock);
  equal((await impl.health(reading, context())).description, `SurrealDB ${input.version}`);
});

await check("a wrong password is refused", async () => {
  const { message } = await refusal(open({ password: "not it" }));
  must(message.startsWith("The server refused the user name, the password or the token."), message);
});

for (const [name, handle] of [
  ["a read-only connection", reading],
  ["the check of a read-only connection alone, without the server's own block", { ...reading, readOnlyBlock: false }],
] as const) {
  // oxlint-disable-next-line no-await-in-loop -- one after the other, each on the same state.
  await check(`${name} changes nothing with ${input.refused.length} texts it refuses`, async () => {
    const before = await stateOf();
    /* oxlint-disable no-await-in-loop -- one text after the other. */
    for (const text of input.refused) {
      const { message } = await refusal(run(handle, text));
      must(message.endsWith("Nothing was run."), `${text} was answered ${message}`);
    }
    /* oxlint-enable no-await-in-loop */
    equal(await stateOf(), before);
  });
  // oxlint-disable-next-line no-await-in-loop -- as above.
  await check(`${name} changes nothing with ${input.reads.length} texts it runs`, async () => {
    const before = await stateOf();
    const errors: string[] = [];
    /* oxlint-disable no-await-in-loop -- one text after the other. */
    for (const text of input.reads) {
      const error = await run(handle, text).then(
        () => undefined,
        (thrown: unknown) => thrown as Error,
      );
      if (error !== undefined) {
        must(!error.message.includes("Nothing was"), `${text} was not sent: ${error.message}`);
        errors.push(`\n        ${text}: ${error.message}`);
      }
      equal(await stateOf(), before);
    }
    /* oxlint-enable no-await-in-loop */
    return `the server answered these with an error:${errors.join("")}`;
  });
}

await check("a USE in front of a text names the place and makes none", async () => {
  const before = (await did("INFO FOR ROOT"))[0].namespaces;
  equal((await run(reading, "USE NS shop DB live;\nSELECT VALUE name FROM person ORDER BY name")).rows, [["a"], ["b"]]);
  // From where the server makes no place for a header, a text there is refused or finds nothing.
  await run(writing, "USE NS nowhere DB nowhere; RETURN 1").catch(() => undefined);
  equal((await did("INFO FOR ROOT"))[0].namespaces, before);
  const error = (await refusal(run(reading, "USE NS shop DB live;\nRETURN 'ü' x"))) as Loose;
  must(error.message.startsWith("Parse error"), error.message);
});

await check("a write is answered, and one an error takes back is an error", async () => {
  equal((await run(writing, "CREATE log:7 SET at = 1 RETURN VALUE at")).rows, [[1]]);
  await refusal(run(writing, "BEGIN; CREATE log:8; THROW 'x'; COMMIT"));
  equal((await did("USE NS t DB t; SELECT VALUE id FROM log:7, log:8; DELETE log"))[1], ["log:7"]);
});

await check("a full page of a text that writes does not end it", async () => {
  await did("USE NS t DB t; REMOVE TABLE IF EXISTS w");
  equal((await run(writing, "CREATE |w:20000| SET n = 1", { page: { limit: 5, offset: 0 } })).count, 5);
  equal((await did("USE NS t DB t; SELECT VALUE c FROM (SELECT count() AS c FROM w GROUP ALL)"))[1], [20_000]);
});

await check(`${input.records.toLocaleString("en-US")} records are read, and pages end the call`, async () => {
  await did(
    `USE NS t DB t; REMOVE TABLE IF EXISTS big; CREATE |big:${input.records}| SET n = rand::int(0, 1000000), t = 'some text to read' RETURN NONE`,
  );
  await rest(30_000);
  const started = performance.now();
  let most = 0;
  const watch = setInterval(() => (most = Math.max(most, process.memoryUsage().rss)), 50);
  const { count } = await run(reading, "SELECT * FROM big");
  clearInterval(watch);
  const whole = Math.round(performance.now() - started);
  equal(count, input.records);
  const page = performance.now();
  equal((await run(reading, "SELECT * FROM big", { page: { limit: 100, offset: 0 } })).count, 100);
  const first = Math.round(performance.now() - page);
  await rest(2_000);
  const later = performance.now();
  equal((await run(reading, "SELECT * FROM big", { page: { limit: 100, offset: input.records - 50 } })).count, 50);
  must(most < 1_200 * 1_048_576, `the process held ${Math.round(most / 1_048_576)} MiB`);
  return `all in ${whole} ms with ${Math.round(most / 1_048_576)} MiB, the first page in ${first} ms, the last in ${Math.round(performance.now() - later)} ms`;
});

await check("a record above the server's bound is named, and the ones beside it are read", async () => {
  await did(
    "USE NS t DB t; REMOVE TABLE IF EXISTS wide; CREATE wide:1 SET t = 'a'; LET $x = string::repeat('x', 1000000); CREATE wide:2 SET t = [$x, $x, $x, $x, $x]; CREATE wide:3 SET t = 'b'",
  );
  const { message } = await refusal(run(reading, "SELECT * FROM wide"));
  equal((await run(reading, "SELECT VALUE t FROM wide:1, wide:3")).rows, [["a"], ["b"]]);
  equal((await run(reading, "RETURN 1")).rows, [[1]]);
  return message;
});

const TEXTS: Readonly<Record<string, { readonly text: string; readonly reads: boolean }>> = {
  "a read that computes": {
    text: "SELECT count() FROM few WHERE (SELECT count() FROM few WHERE n < $parent.n GROUP ALL)[0].count > 5 GROUP ALL",
    reads: true,
  },
  "a read that streams": {
    text: "SELECT *, (SELECT count() FROM few WHERE n < $parent.n LIMIT 200) AS c FROM few",
    reads: true,
  },
  "a loop": { text: "FOR $i IN 0..200000000 { LET $x = $i + 1 }", reads: true },
  "one write": { text: "CREATE |w:1500000| SET n = 1, t = 'text' RETURN NONE", reads: false },
  "two writes": { text: "CREATE v:1; CREATE |w:1500000| SET n = 1 RETURN NONE; CREATE v:2", reads: false },
};
const ORDERS: Readonly<Record<string, readonly ("cancel" | "abort")[]>> = {
  "a cancel": ["cancel"],
  "an abort": ["abort"],
  "a cancel, then an abort": ["cancel", "abort"],
  "an abort, then a cancel": ["abort", "cancel"],
};
/** The end takes 20 ms to arrive, and a sample of the server's rest a tenth of a second or two. */
const ENDS_WITHIN_MS = 400;

/** Stops `text` in `order`, and answers what the package said and how long the server went on. */
async function stopped(handle: Loose, text: string, order: readonly ("cancel" | "abort")[]): Promise<Loose> {
  await did("USE NS t DB t; REMOVE TABLE IF EXISTS w; REMOVE TABLE IF EXISTS v; DEFINE TABLE w; DEFINE TABLE v");
  await rest(20_000);
  const controller = new AbortController();
  const started = processorMs();
  const ending = refusal(run(handle, text, { runId: "one", ctx: context(controller.signal) }));
  await pause(150);
  must(processorMs() - started > 20, "the text was over before it was stopped");
  for (const step of order) {
    if (step === "abort") controller.abort();
    // oxlint-disable-next-line no-await-in-loop -- the two follow each other.
    else await impl.console.cancel(handle, { runId: "one" }, context());
  }
  const at = performance.now();
  const { message } = await ending;
  const toldMs = performance.now() - at;
  const restMs = await rest(20_000);
  const [, w, v] = await did("USE NS t DB t; SELECT VALUE id FROM w LIMIT 1; SELECT VALUE id FROM v");
  return { message, toldMs, restMs, w: w.length, v };
}

await did("USE NS t DB t; REMOVE TABLE IF EXISTS few; CREATE |few:40000| SET n = rand::int(0, 1000000) RETURN NONE");
for (const [kind, { text, reads }] of Object.entries(TEXTS)) {
  // oxlint-disable-next-line no-await-in-loop -- one after the other on the same server.
  await check(`stop: ${kind} ends on the server in each of the four orders, ${input.stops} times each`, async () => {
    const relay = await farAway();
    const handle = await open({ port: relay.port });
    let slowest = 0;
    try {
      /* oxlint-disable no-await-in-loop -- one stop after the other. */
      for (const [name, order] of Object.entries(ORDERS)) {
        for (let each = 0; each < input.stops; each += 1) {
          const { message, toldMs, restMs, w, v } = await stopped(handle, text, order);
          must(message.includes(reads ? "The statement was cancelled." : "look at the data"), `${name}: ${message}`);
          must(toldMs < 100, `${name}: told after ${toldMs} ms`);
          must(restMs <= ENDS_WITHIN_MS, `${name}: the server went on for ${restMs} ms`);
          must(w === 0, `${name}: the write that was stopped is there`);
          if (kind === "two writes") equal(v, ["v:1"]);
          slowest = Math.max(slowest, restMs);
        }
      }
      /* oxlint-enable no-await-in-loop */
    } finally {
      await impl.close(handle);
      relay.close();
    }
    return `the server was at rest after at most ${slowest} ms`;
  });
}

await check("stop: an end that does not arrive is seen by this check", async () => {
  const relay = await farAway(true);
  const handle = await open({ port: relay.port });
  try {
    const { restMs } = await stopped(handle, "FOR $i IN 0..3000000 { LET $x = $i + 1 }", ["cancel"]);
    must(restMs > ENDS_WITHIN_MS, `the server was at rest after ${restMs} ms`);
    return `the server went on for ${restMs} ms`;
  } finally {
    await impl.close(handle);
    relay.close();
  }
});

await check("the time of a statement ends it on the server", async () => {
  await rest(20_000);
  const error = await refusal(
    run({ ...writing, statementTimeoutMs: 300 }, "FOR $i IN 0..200000000 { LET $x = $i + 1 }"),
  );
  must(error.message.includes("took longer than its time"), error.message);
  must((await rest(20_000)) <= ENDS_WITHIN_MS, "the server went on");
});

await check("no answer, error or warning holds the password", async () => {
  const forms = [input.password, btoa(`${input.user}:${input.password}`), encodeURIComponent(input.password)];
  must(!seen.some((text) => forms.some((form) => text.includes(form))), "one does");
  return `${seen.length} were looked through`;
});

await impl.close(writing);
await impl.close(reading);
await did("REMOVE NAMESPACE IF EXISTS t");
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
