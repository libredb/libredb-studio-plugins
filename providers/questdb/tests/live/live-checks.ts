/**
 * The live check's own checks: the package's built bundle against a real server, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (questdb-live.ts writes it) with the bundle's path and the server. It prints one line
 * for each check, never a password, and exits with 1 when one failed. What a stopped statement came to is read from
 * the server itself, over a connection with 20 ms each way, never from what the package says.
 */
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { createServer, connect, type AddressInfo, type Socket } from "node:net";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface Input {
  readonly bundle: string;
  readonly version: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly liveViews: boolean;
  /** How often each kind of statement is stopped in each order. */
  readonly stops: number;
  readonly kinds: readonly string[];
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;
const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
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

async function open({ port = input.port, refuseWrites = false, password = input.password } = {}): Promise<Loose> {
  const { handle } = await impl.open({
    ...context(),
    engine: "questdb",
    connectionId: "live",
    connection: { host: "127.0.0.1", port, user: input.user, password },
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

async function run(
  handle: Loose,
  statement: string,
  page: object = { unlimited: true },
  { plan = false, runId = undefined as string | undefined, ctx = context() } = {},
): Promise<Loose> {
  const answer = await impl.console.execute(handle, { statement, page, plan, runId }, ctx);
  const [result] = answer.results;
  const rows: unknown[][] = [];
  let [count, done] = [0, false];
  while (!done) {
    // oxlint-disable-next-line no-await-in-loop -- one pull after another, as the host asks.
    const batch = await result.next(LIMIT);
    count += batch.rows.length;
    if (rows.length < 1_000) rows.push(...batch.rows);
    done = batch.done;
  }
  const end = await result.close();
  if (count < 1_000) seen.push(JSON.stringify([rows, answer.warnings]));
  return { columns: result.columns, rows, count, end, warnings: answer.warnings };
}

/** One statement of the check itself, to look at what the package left behind. */
async function ask(query: string): Promise<unknown[][]> {
  const url = `http://127.0.0.1:${input.port}/exec?${new URLSearchParams({ query }).toString()}`;
  const response = await fetch(url, { headers: { authorization: `Basic ${btoa(`${input.user}:${input.password}`)}` } });
  const text = await response.text();
  if (response.status !== 200) throw new Error(`${query} answered ${text.slice(0, 300)}`);
  return (JSON.parse(text) as { dataset?: unknown[][] }).dataset ?? [];
}

/** Everything a statement of the editor could have changed, as one text. */
async function state(): Promise<string> {
  const parts: string[] = [];
  for (const query of [
    "select id, table_name, partitionBy, walEnabled, dedup, ttlValue, table_type, maxUncommittedRows, o3MaxLag, table_suspended, table_row_count from tables() order by id",
    ...["plain", "trades", "types", "nowal", "quotes"].map((name) => `select * from table_columns('${name}')`),
    "select * from plain",
    // The last digits of a sum of doubles depend on how the server shares the rows out.
    "select count(), min(price), max(price), round(sum(price), 4), round(sum(amount), 4) from trades",
    "select view_name, view_sql from views() order by 1",
    "select view_name, view_sql, view_status, last_refresh_start_timestamp from materialized_views() order by 1",
    "select name, sequencerTxn, suspended from wal_tables() order by 1",
    "select name, numRows, attached, isParquet from table_partitions('trades')",
    "select * from checkpoint_status()",
    "select property_path, value from (show parameters) order by 1",
    "select path, diskSize from export_files() order by 1",
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other, on a small server.
    parts.push(JSON.stringify(await ask(query)));
  }
  return parts.join("\n");
}

/** That nothing of `before` is another now, or what is. */
async function unchanged(before: string): Promise<void> {
  const [was, is] = [before.split("\n"), (await state()).split("\n")];
  equal(
    is.filter((part, at) => part !== was[at]),
    [],
  );
}

/** A way to the server on which every byte takes `ms` longer, in both directions. */
async function distant(ms: number): Promise<{ readonly port: number; close(): void }> {
  const sockets = new Set<Socket>();
  const later = (from: Socket, to: Socket): void => {
    from.on("data", (bytes) => {
      setTimeout(() => {
        if (to.destroyed) return;
        if (!to.write(bytes)) from.pause();
      }, ms);
    });
    to.on("drain", () => from.resume());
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

console.log(`\n== QuestDB ${input.version}, ${runtime}`);
const handle = await open();
const guarded = await open({ refuseWrites: true });

await check("health and the cautions", async () => {
  const health = await impl.health(handle, context());
  must(health.description === `QuestDB ${input.version}`, health.description);
  equal((await impl.testConnection.check(handle, context())).cautions, []);
});
await check("a wrong password is refused", async () => {
  const { kind, message } = await refusal(open({ password: `${input.password}x` }));
  equal([kind, message.startsWith("The server refused the user name or the password.")], ["authentication", true]);
});

await check("every type arrives as the server holds it", async () => {
  const { columns, rows, warnings } = await run(handle, "select * from types");
  const cell = (row: number, name: string) => rows[row][columns.findIndex((each: Loose) => each.name === name)];
  equal(cell(0, "l"), "9007199254740993");
  equal(cell(2, "l"), "-9223372036854775807");
  equal(cell(3, "l"), 9007199254740991);
  equal(cell(3, "d"), 5e-324);
  equal(cell(2, "d"), 1.7976931348623157e308);
  equal(cell(0, "dec1"), "1234567890123456789012345678.0123456789");
  equal(cell(0, "dec2"), "1.10");
  equal(cell(0, "tn"), "2026-12-20T00:00:00.123456789Z");
  equal(cell(0, "v"), 'vär "q" \\ ');
  equal(cell(0, "arr2"), [
    [1, 2],
    [3, 4],
  ]);
  equal([cell(1, "i"), cell(1, "s"), cell(2, "s")], [null, null, ""]);
  equal(columns.find(({ name }: Loose) => name === "arr2").type, "DOUBLE[][]");
  must(warnings[0]?.message.startsWith("bin is binary"), "no notice of the binary column");
});

await check("a page is the rows asked for, in each form of a statement", async () => {
  const page = { limit: 3, offset: 2 };
  equal((await run(handle, "select x from long_sequence(9)", page)).rows, [[3], [4], [5]]);
  equal((await run(handle, "select x from long_sequence(9) limit -4", page)).rows, [[8], [9]]);
  equal((await run(handle, "plain", page)).rows, [[3, null]]);
  equal((await run(handle, "declare @a := 5 select @a from long_sequence(4)", page)).count, 2);
  equal((await run(handle, "select timestamp, avg(price) from trades sample by 1d", page)).count, 3);
  equal((await run(handle, "trades latest on timestamp partition by symbol", { limit: 9, offset: 0 })).count, 3);
  equal((await run(handle, "select x from long_sequence(9)", { limit: 0, offset: 0 })).count, 0);
});

await check("a plan, and the place of an error behind a letter of two units", async () => {
  must((await run(handle, "select * from plain", undefined, { plan: true })).count > 0, "no plan");
  const text = "select '\u{1f600}', nope from plain";
  for (const plan of [false, true]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other.
    equal((await refusal(run(handle, text, undefined, { plan }))).position, text.indexOf("nope") + 1);
  }
});

await check("an error behind rows, one that breaks the answer, and a statement too long are told", async () => {
  const late = await refusal(
    run(
      handle,
      "select x, lpad('', (case when x = 90000 then 2000000 else 2 end)::int, 'x') a from long_sequence(99999)",
    ),
  );
  must(late.message.startsWith("breached memory limit"), late.message);
  const broken = await refusal(run(handle, "select x, (x * 400)::decimal(3,1) d from long_sequence(5)"));
  must(/could not be read|inconvertible value/.test(broken.message), broken.message);
  const long = await refusal(run(handle, `select '${"a".repeat(70_000)}'`));
  must(long.message.includes("http.request.header.buffer.size"), long.message);
});

await check("a million rows are read in little memory", async () => {
  globalThis.gc?.();
  const before = process.memoryUsage().rss;
  let most = before;
  const watch = setInterval(() => (most = Math.max(most, process.memoryUsage().rss)), 20);
  const started = performance.now();
  const { count, end } = await run(handle, "select x, 'some text of a row' t, x * 0.5 d from long_sequence(1000000)");
  clearInterval(watch);
  equal([count, end], [1_000_000, { rowCount: 1_000_000 }]);
  return `${Math.round(performance.now() - started)} ms, ${Math.round((most - before) / 1_048_576)} MiB more at most`;
});

await check("the tree: counts, lists, columns and sources", async () => {
  const tree = async (request: object) => impl.objects.tree(handle, request, context());
  const { counts } = await tree({ action: "count", container: [] });
  equal([counts.table.count, counts.view.count, counts.materialized_view.count], [7, 2, 1]);
  equal(counts.live_view.count, input.liveViews ? 1 : 0);
  const { objects: views } = await tree({ action: "list", container: [], kind: "view" });
  must(views.find(({ name }: Loose) => name === "broken").status !== undefined, "the broken view has no status");
  const { detail } = await tree({ action: "describe", path: ["trades"], kind: "table" });
  equal([detail.columns.length, detail.indexes], [5, [{ name: "symbol", columns: ["symbol"], unique: false }]]);
  for (const [name, kind] of [
    ["we ird.name", "table"],
    ["tüblo", "table"],
    ["btc", "view"],
    ["trades_1h", "materialized_view"],
    ...(input.liveViews ? [["lv", "live_view"]] : []),
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one object after the other.
    const { parts } = await impl.objects.source(handle, { path: [name], kind }, context());
    must(
      parts.every(({ text }: Loose) => typeof text === "string"),
      `${name}: ${JSON.stringify(parts)}`,
    );
  }
});

await check("the panels", async () => {
  const panel = async (request: object) => impl.monitoring.panel(handle, request, context());
  const { overview } = await panel({ panel: "overview" });
  equal([overview.tableCount, overview.version], [7, input.version]);
  must(overview.databaseSizeBytes > 0 && overview.metrics.length >= 6, "figures are missing");
  must((await panel({ panel: "tables" })).tables.length >= 7, "tables are missing");
  const slow = run(handle, "select count_distinct(x % 77777) from long_sequence(900000000)", undefined, {
    runId: "slow",
  });
  slow.catch(() => undefined);
  await pause(400);
  const { activeSessions } = await panel({ panel: "activeSessions", limit: 50 });
  equal(
    activeSessions.map(({ query }: Loose) => query),
    ["select count_distinct(x % 77777) from long_sequence(900000000)"],
  );
  equal(await impl.console.cancel(handle, { runId: "slow" }, context()), { cancelled: true });
  await refusal(slow);
});

await check(`a read-only connection runs reads and changes nothing, over ${input.kinds.length} kinds`, async () => {
  const before = await state();
  const [ran, stopped]: [string[], string[]] = [[], []];
  for (const kind of input.kinds) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other, so a change names its statement.
    const error = await run(guarded, kind).then(
      () => undefined,
      (thrown: Loose) => thrown.cause as Loose,
    );
    (error === undefined ? ran : stopped).push(kind);
    must(error === undefined || ["refused-before-send", "query"].includes(error.kind), `${kind}: ${error?.message}`);
  }
  equal(
    ran.filter((kind) => !/^(?:select|with a as \(select 1\)|plain$|\(select|declare|show|explain)/.test(kind)),
    [],
  );
  must(ran.length >= 17, `only ${ran.length} ran: ${ran.join("; ")}`);
  await unchanged(before);
  return `${ran.length} ran, ${stopped.length} were refused`;
});

await check("a read-only connection names no function that acts, in any case and place", async () => {
  const before = await state();
  for (const name of [
    ...["flush_query_cache", "reload_config", "dump_thread_stacks", "dump_memory_usage", "hydrate_table_metadata"],
    ...["cancel_query", "rnd_log", "simulate_warnings", "simulate_crash"],
  ]) {
    for (const text of [`select ${name}()`, `SELECT * FROM (SELECT ${name.toUpperCase()} ( ))`]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      const { kind, message } = await refusal(run(guarded, text));
      equal([kind, message.includes(`names ${name},`)], ["refused-before-send", true]);
    }
  }
  await unchanged(before);
});

/** The statements that are stopped, each with the table it writes, if any. */
const STOPPED: Readonly<Record<string, readonly [statement: string, table?: string]>> = {
  "a read that computes": ["select count_distinct(x % 77777) from long_sequence(900000000)"],
  "a read that streams": ["select x, x * 2 y from long_sequence(500000000)"],
  "an INSERT into a table with WAL": [
    "insert into stopped select x, timestamp_sequence('2026-01-01', 1000) from long_sequence(30000000)",
    "create table stopped (a long, ts timestamp) timestamp(ts) partition by day wal",
  ],
  "an INSERT into a table without WAL": [
    "insert into stopped select x, timestamp_sequence('2026-01-01', 1000) from long_sequence(30000000)",
    "create table stopped (a long, ts timestamp) timestamp(ts) partition by day bypass wal",
  ],
  "a CREATE TABLE AS": ["create table stopped as (select x a from long_sequence(60000000))", ""],
};
const ORDERS = ["cancel alone", "abort, then cancel", "cancel, then abort", "abort alone"] as const;

/** Whether a statement of the editor runs on the server. */
const runs = async (): Promise<boolean> =>
  (await ask("select count() from query_activity() where query like '/* libredb-%'"))[0]?.[0] !== 0;

/** What is stored in the table a stopped statement writes: its rows, and the writes it has taken. */
async function stored(): Promise<string> {
  const [found] = await ask("select count() from tables() where table_name = 'stopped'");
  if (found?.[0] === 0) return "no table";
  const [wal] = await ask("select sequencerTxn, writerTxn from wal_tables() where name = 'stopped'");
  return JSON.stringify([(await ask("select count() from stopped"))[0], wal]);
}

async function stopOnce(session: Loose, name: string, order: (typeof ORDERS)[number], wait: number): Promise<string> {
  const [statement, table] = STOPPED[name] as (typeof STOPPED)[string];
  if (table !== undefined) await ask("drop table if exists stopped");
  if (table) await ask(table);
  const empty = table === undefined ? "" : await stored();
  const [controller, runId] = [new AbortController(), `stop-${Math.random()}`];
  const ran = run(session, statement, undefined, { runId, ctx: context(controller.signal) }).then(
    () => undefined,
    (thrown: Loose) => (thrown.cause ?? thrown) as Loose,
  );
  await pause(wait);
  const cancel = async (): Promise<boolean> =>
    (await impl.console.cancel(session, { runId }, context(undefined, 10_000))).cancelled;
  let told: Promise<boolean> | undefined;
  if (order === "abort, then cancel") controller.abort();
  if (order !== "abort alone") told = cancel();
  if (order === "cancel, then abort" || order === "abort alone") controller.abort();
  const started = performance.now();
  const [error, cancelled] = await Promise.all([ran, told]);
  const took = performance.now() - started;
  must(took < 9_000, `it took ${Math.round(took)} ms`);
  if (error === undefined) {
    must(cancelled !== true, "the statement answered, and the cancel said that it ended it");
    return "finished";
  }
  equal(error.kind, "cancelled");
  must(cancelled !== false, `the cancel said that it ended nothing, and the run ${error.message}`);
  // A read is over once the server finds its connection closed.
  // oxlint-disable no-await-in-loop -- one look after the other.
  for (let look = 0; await runs(); look += 1) {
    must(table === undefined && look < 40, "the statement still runs on the server");
    await pause(50);
  }
  // oxlint-enable no-await-in-loop
  if (table === undefined) return "ended";
  const first = await stored();
  if (error.message.includes("Nothing was run")) equal(first, empty);
  if (table === "") equal(first, "no table");
  await pause(250);
  // A table with WAL takes up what is stored already, and no new write comes.
  const writes = (text: string) => (text === "no table" ? text : ((JSON.parse(text) as unknown[][])[1]?.[0] ?? text));
  equal(writes(await stored()), writes(first));
  return "ended";
}

const far = await distant(20);
const distantSession = await open({ port: far.port });
for (const name of Object.keys(STOPPED)) {
  // oxlint-disable-next-line no-await-in-loop -- one kind after the other, on a server of 2 CPUs.
  await check(`${name}, stopped with 20 ms each way`, async () => {
    const outcomes: Record<string, number> = {};
    for (const order of ORDERS) {
      for (let each = 0; each < input.stops; each += 1) {
        const wait = [0, 10, 30, 60, 150, 400][each % 6] as number;
        const outcome = await stopOnce(distantSession, name, order, wait).catch((error: Error) => {
          throw new Error(`${order}, ${wait} ms after the start: ${error.message}`);
        });
        outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
      }
    }
    return Object.entries(outcomes)
      .map(([outcome, count]) => `${count} ${outcome}`)
      .join(", ");
  });
}
await ask("drop table if exists stopped");

await check("a write out of time is ended inside its call", async () => {
  const statement = "create table stopped as (select x a from long_sequence(900000000))";
  const error = await refusal(run(distantSession, statement, undefined, { ctx: context(undefined, 4_000) }));
  equal([error.kind, error.message.includes("the server ended it")], ["timeout", true]);
  equal([await runs(), await stored()], [false, "no table"]);
});
await impl.close(distantSession, context());
far.close();

await impl.close(handle, context());
await impl.close(guarded, context());
await check("the password is in no answer and no refusal", async () => {
  const all = seen.join("\n");
  must(!all.includes(input.password), "the password is there");
  must(!all.includes(btoa(`${input.user}:${input.password}`)), "its Basic form is there");
});

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
