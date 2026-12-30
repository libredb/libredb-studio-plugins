/**
 * The live check's own checks: the package's built bundle against a real server, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (manticore-live.ts writes it) with the bundle's path and the server. It prints one
 * line for each check, never a password, and exits with 1 when one failed. What a stopped statement came to is read
 * from the server itself, over a connection with 20 ms each way, never from what the package says.
 */
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface SignIn {
  readonly user: string;
  readonly password: string;
}

interface Input {
  readonly bundle: string;
  readonly mode: "open" | "users" | "tls";
  readonly version: string;
  readonly port: number;
  /** The administrator's. */
  readonly signIn?: SignIn;
  /** The passwords of the other users. */
  readonly users: Readonly<Record<string, string>>;
  readonly ca: string;
  readonly otherCa: string;
  /** How often each kind of statement is stopped in each order. */
  readonly stops: number;
  readonly reads: readonly string[];
  readonly writes: readonly string[];
  readonly searches: readonly { readonly text: string; readonly tight: string; readonly limited: boolean }[];
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;
const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
/** Everything the package answered or refused, to look for a password in. */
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

interface Opening {
  readonly port?: number;
  readonly host?: string;
  readonly refuseWrites?: boolean;
  readonly signIn?: SignIn | undefined;
  readonly tls?: object;
}

async function open(opening: Opening = {}): Promise<Loose> {
  const { port = input.port, host = "127.0.0.1", refuseWrites = false, tls } = opening;
  const signIn = "signIn" in opening ? opening.signIn : input.signIn;
  const { handle } = await impl.open({
    ...context(),
    engine: "manticore",
    connectionId: "live",
    connection: { host, port, ...signIn },
    ...(tls === undefined ? {} : { tls }),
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
    const said = await work();
    passed += 1;
    console.log(`ok    ${name}${typeof said === "string" ? `: ${said}` : ""}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name}: ${(error as Error).message}`);
  }
}

async function refusal(work: Promise<unknown>): Promise<Loose> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown as Loose,
  );
  if (error === undefined) throw new Error("nothing was refused");
  seen.push(JSON.stringify([error.message, error.stack, String(error.cause)]));
  return error.cause ?? error;
}

const LIMIT = { maxRows: 10_000, maxBytes: 1_048_576, measure: (row: unknown[]) => JSON.stringify(row).length };
const ALL = { unlimited: true };

interface Ran {
  readonly columns: readonly { readonly name: string; readonly type: string }[];
  readonly rows: readonly (readonly unknown[])[];
  /** Every result, the first among them. */
  readonly all: readonly (readonly (readonly unknown[])[])[];
  readonly count: number | undefined;
  readonly warnings: readonly string[];
  readonly pageApplied: boolean;
}

async function run(
  handle: Loose,
  statement: string,
  page: object = { limit: 100, offset: 0 },
  { runId = undefined as string | undefined, ctx = context() } = {},
): Promise<Ran> {
  const answer = await impl.console.execute(handle, { statement, page, runId }, ctx);
  const all: unknown[][][] = [];
  for (const result of answer.results) {
    const rows: unknown[][] = [];
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- one pull after another, as the host asks.
      const batch = await result.next(LIMIT);
      for (const row of batch.rows) rows.push(row);
      done = batch.done;
    }
    all.push(rows);
  }
  if ((all[0]?.length ?? 0) < 1_000) seen.push(JSON.stringify([all, answer.warnings]));
  const [first] = answer.results;
  const warnings = answer.warnings.map(({ message }: Loose) => message);
  const { pageApplied } = answer;
  return { columns: first.columns, rows: all[0] ?? [], all, count: first.rowCount, warnings, pageApplied };
}

/** One statement of the check itself, to look at what the package left behind. */
async function ask(query: string): Promise<Loose> {
  const { signIn } = input;
  const response = await fetch(`http://127.0.0.1:${input.port}/sql?mode=raw`, {
    method: "POST",
    body: new URLSearchParams({ query }),
    headers: signIn === undefined ? {} : { authorization: `Basic ${btoa(`${signIn.user}:${signIn.password}`)}` },
  });
  return JSON.parse(await response.text());
}
const rowsOf = async (query: string): Promise<Loose[]> => {
  const answer = await ask(query);
  if (!Array.isArray(answer)) throw new Error(`${query} answered ${JSON.stringify(answer).slice(0, 300)}`);
  return answer[0].data ?? [];
};

/** Everything a statement of the editor could have changed, each part a text. */
async function state(): Promise<string[]> {
  const parts: string[] = [];
  const tables = await rowsOf("SHOW TABLES");
  parts.push(JSON.stringify(tables));
  for (const { Table: name, Type: type } of tables) {
    // oxlint-disable no-await-in-loop -- one after the other, on a small server.
    parts.push(JSON.stringify(await rowsOf(`SHOW CREATE TABLE \`${name}\``)));
    if (type !== "rt") continue;
    const rows = name === "big" ? "COUNT(*), SUM(n), SUM(g)" : "*";
    parts.push(JSON.stringify(await rowsOf(`SELECT ${rows} FROM \`${name}\` ORDER BY id ASC`)));
    // oxlint-enable no-await-in-loop
  }
  const variables = await rowsOf("SHOW VARIABLES");
  parts.push(JSON.stringify(variables.filter(({ Variable_name: name }) => !/time|last|user/.test(name))));
  return parts;
}

/** That nothing of `before` is another now, or what is. */
async function unchanged(before: readonly string[]): Promise<void> {
  const is = await state();
  equal([is.length, is.filter((part, at) => part !== before[at])], [before.length, []]);
}

/** A way to the server on which every byte takes `ms` longer, in both directions. */
async function distant(ms: number): Promise<{ readonly port: number; close(): void }> {
  const sockets = new Set<Socket>();
  const later = (from: Socket, to: Socket): void => {
    from.on("data", (bytes) => setTimeout(() => to.destroyed || to.write(bytes), ms));
    from.on("close", () => setTimeout(() => to.destroy(), ms));
    from.on("error", () => undefined);
  };
  const server = createServer((near) => {
    const far = connect(input.port, "127.0.0.1");
    sockets.add(near).add(far);
    later(near, far);
    later(far, near);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    port: (server.address() as AddressInfo).port,
    close() {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

const tree = (handle: Loose, request: object): Promise<Loose> => impl.objects.tree(handle, request, context());
const panel = (handle: Loose, request: object): Promise<Loose> => impl.monitoring.panel(handle, request, context());
const cautions = async (handle: Loose): Promise<string[]> =>
  (await impl.testConnection.check(handle, context())).cautions.map(({ id }: Loose) => id);

/** A search of many seconds, so a stop always meets it. */
const SLOW = `SELECT id, (${Array.from({ length: 160 }, (_, at) => `LEVENSHTEIN(s,'${"abcdefghij".repeat(12)}${at}')`).join("+")}) x FROM big ORDER BY x DESC`;

/** What the server shows for the one that asks, for a KILL, and for Buddy, which asks small things of its own every few seconds. */
const NOT_OURS = /^(?:show_\w+|desc|kill|)$/;
/** The connections that work on the server now for this check. */
const working = async (): Promise<Loose[]> =>
  (await rowsOf("SHOW THREADS")).filter((row) => row["Thread status"] === "working" && !NOT_OURS.test(row.Info));

async function openChecks(): Promise<void> {
  const handle = await open();
  const guarded = await open({ refuseWrites: true });

  await check("health and the cautions", async () => {
    const { description } = await impl.health(handle, context());
    equal(description, `Manticore ${input.version}`);
    equal(await cautions(handle), ["no-sign-in"]);
    const signed = await open({ signIn: { user: "someone", password: "x" } });
    equal(await cautions(signed), ["sign-in-ignored"]);
    await impl.close(signed, context());
  });

  await check("every type arrives as the server holds it", async () => {
    const { columns, rows } = await run(handle, "SELECT * FROM types ORDER BY id ASC");
    const cell = (row: number, name: string) => rows[row]?.[columns.findIndex((each) => each.name === name)];
    equal([cell(0, "id"), cell(2, "id")], [1, "9223372036854775807"]);
    equal(
      [cell(0, "big"), cell(1, "big"), cell(2, "big")],
      ["9007199254740993", 9007199254740991, "-9223372036854775807"],
    );
    equal([cell(0, "body"), cell(0, "tag"), cell(0, "f"), cell(0, "b")], ['it\'s \\ "here"', "ü\n", 1.5, 1]);
    equal([cell(0, "m"), cell(0, "m64"), cell(2, "n")], ["1,2,3", "9007199254740993", 4294967295]);
    equal(JSON.parse(cell(0, "j") as string), { a: { b: [1, 2.5, null] } });
    const parts = await run(handle, "SELECT j.a, j.a.b, m FROM types WHERE id=1");
    must(
      parts.rows[0]?.every((part) => typeof part === "string") === true,
      `a document or a list is no text: ${JSON.stringify(parts.rows)}`,
    );
    const twice = await run(handle, "SELECT id, id, j.missing FROM types ORDER BY id ASC");
    equal(
      [twice.columns.length, new Set(twice.columns.map(({ name }) => name)).size, twice.rows[0]],
      [3, 3, [1, 1, null]],
    );
  });

  await check("a LEFT JOIN without a match shows null, or says that the server leaves out which", async () => {
    const from = "FROM types LEFT JOIN parts ON types.id=parts.tid ORDER BY id ASC";
    equal((await run(handle, `SELECT types.id, types.n, parts.name ${from}`)).rows[1], [3, 0, null]);
    const { message } = await refusal(run(handle, `SELECT types.id, parts.name, types.n ${from}`));
    must(message.startsWith("A row of this answer has fewer values than columns"), message);
    const made = await refusal(run(handle, `SELECT types.id, parts.tid, parts.tid+n ${from}`));
    must(made.message.startsWith("A row of this answer has fewer values than columns"), made.message);
  });

  await check("pages meet every row once, past row 1,000 too", async () => {
    const met = new Set<unknown>();
    for (let offset = 0; offset < 3_000; offset += 250) {
      // oxlint-disable-next-line no-await-in-loop -- one page after the other.
      const { rows } = await run(handle, "SELECT id FROM big ORDER BY g ASC, id ASC", { limit: 251, offset });
      equal(rows.length, 251);
      for (const [id] of rows.slice(0, 250)) met.add(id);
    }
    equal(met.size, 3_000);
    const last = await run(handle, "SELECT id FROM big ORDER BY id ASC", { limit: 100, offset: 99_990 });
    equal([last.rows.length, last.rows.at(-1)], [10, [100_000]]);
    equal((await run(handle, "SELECT id FROM big", { limit: 0, offset: 0 })).rows, []);
  });

  await check("every row of a table is read in one", async () => {
    globalThis.gc?.();
    const before = process.memoryUsage().rss;
    let most = before;
    const watch = setInterval(() => (most = Math.max(most, process.memoryUsage().rss)), 20);
    const started = performance.now();
    const { rows, count } = await run(handle, "SELECT * FROM big ORDER BY id ASC", ALL);
    clearInterval(watch);
    most = Math.max(most, process.memoryUsage().rss);
    equal([rows.length, count, rows.at(-1)?.[0]], [100_000, 100_000, 100_000]);
    return `${Math.round(performance.now() - started)} ms, ${Math.round((most - before) / 1_048_576)} MiB more at most`;
  });

  await check("a facet, a warning about rows that were kept back, and an error", async () => {
    const facet = await run(handle, "SELECT id FROM big ORDER BY id ASC LIMIT 2 FACET g LIMIT 3");
    equal(
      facet.all.map(({ length }) => length),
      [2, 3],
    );
    must(
      facet.warnings.some((text) => text.startsWith("The server answered 2 results")),
      facet.warnings.join(),
    );
    const counts = await run(handle, "SELECT id FROM big LIMIT 1 FACET g ORDER BY g ASC LIMIT 60");
    equal(counts.all[1], (await run(handle, "SELECT g, COUNT(*) FROM big GROUP BY g ORDER BY g ASC LIMIT 60")).rows);
    const short = await run(handle, "SELECT id FROM big ORDER BY id ASC OPTION max_matches=7");
    equal(short.rows.length, 7);
    must(
      short.warnings.some((text) => text.includes("only 7 of the 100 asked for came")),
      short.warnings.join(),
    );
    must((await refusal(run(handle, "SELECT id FROM missing"))).kind === "query", "no error of the query");
  });

  await check("counts of more groups than the server keeps come with a notice, and whole ones without", async () => {
    const grouped = "SELECT n%5000 AS k, COUNT(*) c FROM big GROUP BY k ORDER BY c DESC";
    const { warnings } = await run(handle, grouped);
    must(warnings.length === 1 && warnings[0]?.startsWith("This search makes more groups") === true, warnings.join());
    const whole = await run(handle, `${grouped} OPTION max_matches=5000`);
    equal([whole.rows.length, [...new Set(whole.rows.map(([, count]) => count))]], [100, [20]]);
    equal(whole.warnings, []);
  });

  await check(
    "an UPDATE that gives its table another name is refused, and one without it writes the text",
    async () => {
      await ask("CREATE TABLE named (s string)");
      await ask("INSERT INTO named (id, s) VALUES (1, 'a')");
      const { kind } = await refusal(run(handle, "UPDATE named t SET t.s='keep t in x.y' WHERE t.id=1"));
      equal([kind, await rowsOf("SELECT s FROM named")], ["refused-before-send", [{ s: "a" }]]);
      await run(handle, "UPDATE named SET s='keep t in x.y' WHERE id=1");
      equal(await rowsOf("SELECT s FROM named"), [{ s: "keep t in x.y" }]);
      await ask("DROP TABLE named");
    },
  );

  await check(
    "the same searches without the white space they do not need have the same rows, page and notices",
    async () => {
      let [compared, refused] = [0, 0];
      for (const [at, { text, tight }] of input.searches.entries()) {
        const page = { limit: 51, offset: at % 4 === 0 ? 990 : 0 };
        const read = (sql: string): Promise<Loose> =>
          run(handle, sql, page).then(
            // The server says of a hint in one answer that it cannot follow it, and in the next to the same text nothing.
            ({ all, warnings, pageApplied }) => ({
              ...{ all, pageApplied },
              warnings: warnings.filter((warning) => !warning.includes("hint error")),
            }),
            (thrown: Loose) => ({ refused: ((thrown.cause ?? thrown) as Loose).kind }),
          );
        // oxlint-disable no-await-in-loop -- one text after the other, so a difference names its own.
        const [plain, close] = [await read(text), await read(tight)];
        // oxlint-enable no-await-in-loop
        if ("refused" in plain) {
          refused += 1;
          continue;
        }
        equal([tight, close], [tight, plain]);
        compared += 1;
      }
      must(compared > input.searches.length * 0.7, `only ${compared} had rows to compare`);
      return `${compared} the same, ${refused} refused by the server`;
    },
  );

  await check(
    `${input.searches.length} random searches answer what the server answers to the text as typed`,
    async () => {
      let [compared, refused] = [0, 0];
      for (const { text } of input.searches) {
        // oxlint-disable no-await-in-loop -- one text after the other, so a difference names its own.
        const raw = await ask(text);
        const ran = await run(handle, text, { limit: 20, offset: 0 }).then(
          ({ all }) => all,
          (thrown: Loose) => (thrown.cause ?? thrown) as Loose,
        );
        // oxlint-enable no-await-in-loop
        if (!Array.isArray(raw)) {
          must(ran.kind === "query", `${text}: the server says ${raw.error}, and the package ${ran.message ?? "rows"}`);
          refused += 1;
          continue;
        }
        if (!Array.isArray(ran)) throw new Error(`${text}: ${ran.message}`);
        equal([text, ran], [text, raw.map(({ data }) => data.map((row: object) => Object.values(row)))]);
        compared += 1;
      }
      must(compared > input.searches.length * 0.7, `only ${compared} had rows to compare`);
      return `${compared} the same, ${refused} refused by the server`;
    },
  );

  await check("no text the package takes for one statement is two for the server", async () => {
    const parts = [
      "'",
      "\\",
      "/*",
      "*/",
      "*",
      "/",
      ";",
      " ",
      "\n",
      "\r",
      "a",
      "`",
      "--",
      "#",
      "SELECT 2 b",
      '"',
      "/* ; */",
    ];
    let sent = 0;
    for (let each = 0; each < 20_000; each += 1) {
      const some = () =>
        Array.from({ length: Math.floor(Math.random() * 7) }, () => parts[Math.floor(Math.random() * parts.length)]);
      const text = `SELECT 'x${some().join("")}' a ${some().join("")}`;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const answer = await run(handle, text).then(
        ({ all }) => all.length,
        (thrown: Loose) => (thrown.cause ?? thrown).kind as string,
      );
      if (answer === "refused-before-send") continue;
      sent += 1;
      must(answer === 1 || answer === "query", `${JSON.stringify(text)}: ${answer}`);
    }
    must(sent > 200, `only ${sent} were sent`);
    return `${sent} of 20,000 were sent`;
  });

  await check("the tree: counts, lists, columns and a source of each kind", async () => {
    const { counts } = await tree(handle, { action: "count", container: [] });
    const plain = input.version.startsWith("27.") ? 6 : 7;
    equal([counts.table.count, counts.distributed.count, counts.percolate.count], [plain, 1, 1]);
    const { details } = await tree(handle, { action: "describeMany", container: [], kind: "table" });
    equal(details.length, plain);
    for (const [name, kind] of [
      ["types", "table"],
      ["1st", "table"],
      ["every", "distributed"],
      ["rules", "percolate"],
    ]) {
      // oxlint-disable no-await-in-loop -- one object after the other.
      const { detail } = await tree(handle, { action: "describe", path: [name], kind });
      equal(detail.columns.length > 0, kind !== "distributed");
      const { parts } = await impl.objects.source(handle, { path: [name], kind }, context());
      must(parts[0].text.startsWith("CREATE TABLE "), `${name}: ${JSON.stringify(parts)}`);
      // oxlint-enable no-await-in-loop
    }
  });

  await check("the panels", async () => {
    const { overview } = await panel(handle, { panel: "overview" });
    must(overview.version === input.version && overview.metrics.length >= 6, "figures are missing");
    const { tables } = await panel(handle, { panel: "tables" });
    equal(tables.find(({ tableName }: Loose) => tableName === "big").rowCount, 100_000);
    const slow = run(handle, SLOW, undefined, { runId: "slow" });
    slow.catch(() => undefined);
    await pause(400);
    const { activeSessions } = await panel(handle, { panel: "activeSessions", limit: 50 });
    equal(await impl.console.cancel(handle, { runId: "slow" }, context()), { cancelled: true });
    equal((await refusal(slow)).kind, "cancelled");
    const ours = activeSessions.filter(({ query }: Loose) => !NOT_OURS.test(query));
    equal(ours.length, 1);
    return ours[0].query;
  });

  await check("a write tells its rows, and an INSERT makes a table that is not there", async () => {
    equal((await run(handle, "INSERT INTO made (id, title) VALUES (1, 'a')")).count, 1);
    equal((await run(handle, "SELECT * FROM made")).rows.length, 1);
    equal((await run(handle, "DELETE FROM made WHERE id=1")).count, 1);
    await run(handle, "DROP TABLE made");
  });

  await check("a read-only connection runs reads and changes nothing", async () => {
    const before = await state();
    for (const text of input.reads) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its statement.
      await run(guarded, text).catch((error: Loose) => {
        // The one with users answers this one alone.
        throw new Error(`${text}: ${error.message}`);
      });
    }
    for (const text of input.writes) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      equal([text, (await refusal(run(guarded, text))).kind], [text, "refused-before-send"]);
    }
    await unchanged(before);
    return `${input.reads.length} ran, ${input.writes.length} were refused`;
  });

  await stopChecks();
  await impl.close(handle, context());
  await impl.close(guarded, context());
}

/** Rows for about a second: a stop waits 10 seconds for a write, and a slow machine must stay below them. */
const WRITTEN = 20_000;
const WRITE = `REPLACE INTO stopped (id, title, g, n) SELECT id, title, g, n FROM big WHERE id<=${WRITTEN}`;
const GOES_ON = "The server may go on with it until it ends.";
const ORDERS = ["cancel alone", "abort, then cancel", "cancel, then abort", "abort alone"] as const;
const storedNow = async (): Promise<number> => (await rowsOf("SELECT COUNT(*) c FROM stopped"))[0].c;

async function stopOnce(
  session: Loose,
  isRead: boolean,
  order: (typeof ORDERS)[number],
  wait: number,
): Promise<string> {
  if (!isRead) {
    await ask("DROP TABLE IF EXISTS stopped");
    await ask("CREATE TABLE stopped (title text, g int, n int)");
  }
  const [controller, runId] = [new AbortController(), `stop-${Math.random()}`];
  const ran = run(session, isRead ? SLOW : WRITE, undefined, { runId, ctx: context(controller.signal) }).then(
    (answer) => answer,
    (thrown: Loose) => (thrown.cause ?? thrown) as Loose,
  );
  await pause(wait);
  const cancel = async (): Promise<boolean> =>
    (await impl.console.cancel(session, { runId }, context(undefined, 15_000))).cancelled;
  let told: Promise<boolean> | undefined;
  if (order === "abort, then cancel") controller.abort();
  if (order !== "abort alone") told = cancel();
  if (order === "cancel, then abort" || order === "abort alone") controller.abort();
  const [answer, cancelled] = await Promise.all([ran, told]);
  if (answer.message === `The statement was cancelled. ${GOES_ON}`) {
    must(isRead && cancelled !== true, "a statement that may go on was told as ended by the cancel");
    // oxlint-disable-next-line no-await-in-loop -- until it is over, so the next one has the server for itself.
    while ((await working()).length > 0) await pause(100);
    return "left open";
  }
  if (answer.kind === "cancelled") {
    must(cancelled !== false, `the cancel said that it ended nothing, and the run ${answer.message}`);
    if (answer.message.includes("Nothing was run")) {
      await pause(100);
      if (!isRead) equal(await storedNow(), 0);
      equal(await working(), []);
      return "never sent";
    }
    must(isRead, "a write was told as cancelled");
    equal(answer.message, "The statement was cancelled.");
    equal(await working(), []);
    return "ended";
  }
  must(!isRead, `a search answered ${JSON.stringify(answer).slice(0, 200)} ${answer.message}`);
  must(cancelled !== true, "the write went on, and the cancel said that it ended it");
  must(answer.rows !== undefined, String(answer.message));
  equal(answer.warnings[0], "The statement was carried out before the stop reached it.");
  equal(await storedNow(), WRITTEN);
  return "finished";
}

async function stopChecks(): Promise<void> {
  const far = await distant(20);
  const session = await open({ port: far.port });
  for (const isRead of [true, false]) {
    // oxlint-disable-next-line no-await-in-loop -- one kind after the other, on a server of 2 CPUs.
    await check(`${isRead ? "a search" : "a write"}, stopped with 20 ms each way`, async () => {
      const outcomes: Record<string, number> = {};
      let longest = 0;
      for (const order of ORDERS) {
        for (let each = 0; each < input.stops; each += 1) {
          const wait = [300, 0, 60, 90, 120, 30][each % 6] as number;
          const started = performance.now();
          const outcome = await stopOnce(session, isRead, order, wait).catch((error: Error) => {
            throw new Error(`${order}, ${wait} ms after the start: ${error.message}`);
          });
          outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
          longest = Math.max(longest, performance.now() - started);
        }
      }
      must((outcomes[isRead ? "ended" : "finished"] ?? 0) > 0, `none came to its end: ${JSON.stringify(outcomes)}`);
      const counts = Object.entries(outcomes).map(([outcome, count]) => `${count} ${outcome}`);
      return `${counts.join(", ")}, the longest in ${Math.round(longest)} ms`;
    });
  }
  await ask("DROP TABLE IF EXISTS stopped");
  await check("a search out of time is ended inside its call", async () => {
    const { kind, message } = await refusal(run(session, SLOW, undefined, { ctx: context(undefined, 2_000) }));
    const left = await working();
    const ended = "The statement took longer than its time, so it was ended.";
    const open = "The statement took longer than its time, so its answer is no longer waited for.";
    equal([kind, message], ["timeout", message === ended ? ended : `${open} ${GOES_ON}`]);
    if (message === ended) equal(left, []);
  });
  await check("a search that goes on behind a KILL is not told as ended", async () => {
    // The server hands a number beside a quoted text to Buddy, whose search runs over a connection of its own.
    const text = `${SLOW.replace(" ORDER BY", " WHERE n > '0' ORDER BY")} OPTION threads=1`;
    const slow = refusal(run(session, text, undefined, { runId: "buddy" }));
    await pause(300);
    const cancelled = await impl.console.cancel(session, { runId: "buddy" }, context());
    const [{ kind, message }, left] = [await slow, await working()];
    must(left.length > 0, "the search was over before it was stopped, so nothing was looked at");
    equal([kind, message, cancelled], ["cancelled", `The statement was cancelled. ${GOES_ON}`, { cancelled: false }]);
    while ((await working()).length > 0) await pause(200); // oxlint-disable-line no-await-in-loop -- until it is over.
  });
  await impl.close(session, context());
  far.close();
}

async function usersChecks(): Promise<void> {
  const as = (user: string, more: Opening = {}): Promise<Loose> =>
    open({ ...more, signIn: { user, password: input.users[user] as string } });

  await check("a wrong password, none, and a user without a right are told apart", async () => {
    const wrong = await refusal(open({ signIn: { user: "reader", password: "Live-not-this-one-1" } }));
    equal([wrong.kind, wrong.message], ["authentication", "The server refused this user or password."]);
    const none = await refusal(open({ signIn: undefined }));
    equal(
      [none.kind, none.message.startsWith("This server asks for a user and a password.")],
      ["authentication", true],
    );
    const nobody = await refusal(as("nobody"));
    equal(
      [nobody.kind, nobody.message.startsWith("This user is known, and has no right to read.")],
      ["permission", true],
    );
  });

  await check("the administrator's connection has no caution", async () => {
    const handle = await open();
    equal(await cautions(handle), []);
    await impl.close(handle, context());
  });

  await check("a user who may only read sees the tables, and the server refuses a write", async () => {
    const handle = await as("reader");
    const { counts } = await tree(handle, { action: "count", container: [] });
    must(counts.table.count >= 6, "tables are missing");
    equal((await run(handle, "SELECT id FROM big ORDER BY id ASC")).rows.length, 100);
    const { kind, message } = await refusal(run(handle, "DELETE FROM types WHERE id=1"));
    must(kind === "permission" && message.includes("The right it needs is given with GRANT."), message);
    const overview = await panel(handle, { panel: "overview" }).then(
      ({ overview: { metrics } }) => `${metrics.length} figures`,
      (error: Loose) => error.message,
    );
    const slow = run(handle, SLOW, undefined, { runId: "slow" });
    slow.catch(() => undefined);
    await pause(400);
    const { cancelled } = await impl.console.cancel(handle, { runId: "slow" }, context());
    const told = (await refusal(slow)).message;
    await impl.close(handle, context());
    equal([cancelled, told], [false, "The statement was cancelled. The server may go on with it until it ends."]);
    return overview;
  });

  await check("a user who may write ends a search", async () => {
    const handle = await as("writer");
    const slow = run(handle, SLOW, undefined, { runId: "slow" });
    slow.catch(() => undefined);
    await pause(400);
    equal(await impl.console.cancel(handle, { runId: "slow" }, context()), { cancelled: true });
    equal((await refusal(slow)).message, "The statement was cancelled.");
    await impl.close(handle, context());
  });

  await check("a user who may read one table sees that one", async () => {
    const handle = await as("one");
    const { objects } = await tree(handle, { action: "list", container: [], kind: "table" });
    equal(
      objects.map(({ name }: Loose) => name),
      ["types"],
    );
    equal((await refusal(run(handle, "SELECT id FROM big"))).kind, "permission");
    await impl.close(handle, context());
  });
}

async function tlsChecks(): Promise<void> {
  await check("a server with a certificate of its own is read where its authority is given", async () => {
    for (const mode of ["verify-ca", "verify-full"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      const handle = await open({ host: "localhost", tls: { mode, caCert: input.ca } });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      equal((await run(handle, "SELECT 1")).rows, [[1]]);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await impl.close(handle, context());
    }
  });
  await check("and refused where it is not, or where nothing is said of TLS", async () => {
    const other = await refusal(open({ host: "localhost", tls: { mode: "verify-full", caCert: input.otherCa } }));
    must(other.kind === "connection" && other.message.includes("under SSL / TLS"), other.message);
    const system = await refusal(open({ host: "localhost", tls: { mode: "verify-system" } }));
    equal(system.kind, "connection");
    const plain = await refusal(open());
    return plain.message;
  });
}

console.log(`\n== Manticore ${input.version}, ${input.mode}, ${runtime}`);
await { open: openChecks, users: usersChecks, tls: tlsChecks }[input.mode]();
await check("no password is in any answer or refusal", async () => {
  const all = seen.join("\n");
  for (const [user, password] of [
    ...Object.entries(input.users),
    ...Object.values([input.signIn ?? { user: "", password: "" }]).map(({ user: name, password: secret }) => [
      name,
      secret,
    ]),
  ]) {
    if (password === "") continue;
    must(!all.includes(password as string), `the password of ${user} is there`);
    must(!all.includes(btoa(`${user}:${password}`)), `the Basic form of ${user} is there`);
  }
});
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
