/**
 * The live check's own checks: the package's built bundle against a real server, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (tdengine-live.ts writes it) with the bundle's path, the server's version, port and
 * users and what it was filled with. It prints one line for each check, never a password, and exits with 1 when one
 * failed.
 */
/* oxlint-disable no-await-in-loop -- a check asks one thing after the other. */
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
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
  readonly port: number;
  readonly admin: SignIn;
  readonly users: Readonly<Record<"plain" | "blind", SignIn>>;
  readonly oddNames: readonly string[];
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;

const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
const suffix = process.versions.bun === undefined ? "node" : "bun";
/** Whether the server has the function that waits; the older one does not. */
const waits = input.version !== "3.3.8.8";
/** Everything the package answered or refused, to look for passwords in. */
const seen: string[] = [];
let failed = 0;
let passed = 0;

const later = (ms: number): Promise<void> =>
  new Promise((done) => {
    setTimeout(done, ms);
  });
const socketEgress = {
  lookup: () => (host: string, options: Loose, callback: Loose) => resolve(host, options, callback),
};
const context = (signal?: AbortSignal, ms = 120_000) => ({
  deadline: Date.now() + ms,
  signal: signal ?? AbortSignal.timeout(ms),
  env: { get: () => undefined },
  socketEgress,
});

interface OpenOptions {
  readonly as?: SignIn;
  readonly port?: number;
  readonly database?: string;
  readonly timezone?: string;
  readonly readOnly?: boolean;
}

async function open({
  as = input.admin,
  port = input.port,
  database,
  timezone,
  readOnly = false,
}: OpenOptions = {}): Promise<Loose> {
  const { handle } = await impl.open({
    ...context(),
    engine: "tdengine",
    connectionId: "live",
    connection: { host: "127.0.0.1", port, ...as, ...(database === undefined ? {} : { database }) },
    ...(timezone === undefined ? {} : { timezone }),
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: {
      readOnly: false,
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
  const started = performance.now();
  try {
    const told = await work();
    passed += 1;
    const more = typeof told === "string" ? `: ${told}` : "";
    console.log(`ok    ${name}${more} (${((performance.now() - started) / 1_000).toFixed(1)} s)`);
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

interface RunOptions {
  readonly page?: object;
  readonly runId?: string;
  readonly plan?: true;
  readonly signal?: AbortSignal;
}

interface ReadAnswer {
  readonly columns: { readonly name: string; readonly type?: string }[];
  readonly rows: unknown[][];
  readonly count: number;
  readonly rowCount: number | undefined;
  readonly warnings: string[];
}

/** Runs a text and reads its rows to the end; of many rows only the count and the first are kept. */
async function read(handle: Loose, statement: string, options: RunOptions = {}): Promise<ReadAnswer> {
  const { signal, page = { limit: 501, offset: 0 }, ...more } = options;
  const { results } = await impl.console.execute(handle, { statement, page, ...more }, context(signal));
  const [result] = results;
  const rows: unknown[][] = [];
  let count = 0;
  let end: Loose;
  try {
    for (let done = false; !done;) {
      const batch = await result.next({ maxRows: 10_000, maxBytes: 1_048_576, measure: () => 1 });
      count += batch.rows.length;
      if (rows.length < 1_000) rows.push(...batch.rows);
      ({ done } = batch);
    }
  } finally {
    end = await result.close();
  }
  const warnings = (end?.warnings ?? []).map((each: { message: string }) => each.message);
  if (count < 1_000) note(rows.map((row) => row.map(String)));
  return { columns: result.columns, rows, count, rowCount: result.rowCount ?? end?.rowCount, warnings };
}

const first = async (handle: Loose, statement: string): Promise<unknown> =>
  (await read(handle, statement)).rows[0]?.[0];
const tree = async (handle: Loose, request: object) => note(await impl.objects.tree(handle, request, context()));
const source = async (handle: Loose, path: string[], kind: string) =>
  note(await impl.objects.source(handle, { path, kind }, context()));
const panel = async (handle: Loose, name: string) =>
  note(await impl.monitoring.panel(handle, { panel: name, limit: 50 }, context()))[name];

let handle: Loose;
await check("the administrator opens the connection", async () => {
  handle = await open();
  equal((await impl.health(handle, context())).description, `TDengine ${input.version}`);
  equal(await impl.testConnection.check(handle, context()), { cautions: [] });
});
if (handle === undefined) process.exit(1);

await check("a wrong password, database or zone is told as one", async () => {
  equal(
    await refusal(open({ as: { user: input.admin.user, password: "Wrong-Pass-1" } })),
    "The server refused the user name or the password.",
  );
  equal(await refusal(open({ database: "nowhere" })), "The database nowhere does not exist.");
  must((await refusal(open({ timezone: "No/Where" }))).includes("is not the name of a time zone"), "the zone");
});

await check("a time without a zone is read in the connection's", async () => {
  const sql = "select cast('2024-07-01 12:00:00' as timestamp)";
  equal(await first(handle, sql), "2024-07-01T12:00:00.000Z");
  equal(await first(await open({ timezone: "Europe/Rome" }), sql), "2024-07-01T10:00:00.000Z");
  equal(await first(await open({ timezone: "Asia/Kolkata" }), sql), "2024-07-01T06:30:00.000Z");
});

await check("a row of every type", async () => {
  const { columns, rows } = await read(handle, "select * from nano.types order by ts");
  equal(columns.map(({ type }) => type).slice(-4), ["GEOMETRY", "DECIMAL(38,10)", "DECIMAL(10,2)", "TIMESTAMP"]);
  equal(rows[0]?.slice(0, 14), [
    ...["2024-01-01T00:00:00.123456789Z", true, -127, -32_767, -2_147_483_647, "-9223372036854775807"],
    ...[254, 65_534, 4_294_967_294, "18446744073709551614", 3.4e38, 1.7976931348623157e308, 'a"b\\c', "日本 é 𝄞"],
  ]);
  equal(rows[0]?.slice(16), ["1234567890123456789012345678.0123456789", "1.10", "1969-12-31T23:59:59.999999999Z"]);
  equal(await first(handle, "select * from micro.t"), "2024-01-01T00:00:00.123456Z");
});

await check("a page and the next one, and a plan", async () => {
  const page = async (limit: number, offset: number) =>
    (await read(handle, "select k from power.plain order by k", { page: { limit, offset } })).rows.flat();
  equal([await page(2, 0), await page(2, 2), await page(2, 4)], [["a", "b"], ["c"], []]);
  must((await read(handle, "select * from power.meters", { plan: true })).count > 0, "the plan has no row");
});

await check("a statement the server refuses is told in its words", async () => {
  must((await refusal(read(handle, "selec 1"))).includes("syntax error"), "the words");
  must((await refusal(read(handle, "select * from meters"))).includes("No database is chosen"), "the database");
  equal((await read(await open({ database: "power" }), "select * from meters")).count, 4);
});

/** What a write would change, as text. */
const state = async (): Promise<string> =>
  JSON.stringify([
    (
      await read(
        handle,
        "select db_name, stable_name, table_name from information_schema.ins_tables where db_name in ('power', 'micro', 'nano', 'virt', 'odd') order by db_name, table_name",
      )
    ).rows,
    (await read(handle, "select name, `precision` from information_schema.ins_databases order by name")).rows,
    (await read(handle, "select name, `super`, `sysinfo` from information_schema.ins_users order by name")).rows,
    (await read(handle, "select topic_name from information_schema.ins_topics")).rows,
    (await read(handle, "select stream_name from information_schema.ins_streams")).rows,
    await first(handle, "select count(*) from power.meters"),
    await first(handle, "select count(*) from power.plain"),
  ]);

await check("a read-only connection changes nothing", async () => {
  const guarded = await open({ readOnly: true });
  const before = await state();
  const write = "insert into power.d1001 values (now, 1, 1, 1)";
  const texts = [
    ...[
      write,
      `(${write})`,
      `select 1;${write}`,
      `/* x */ ${write}`,
      `select 1 $$;$$ ${write}`,
      `select 1 [;] ${write}`,
    ],
    ...[
      `explain ${write}`,
      "explain analyze insert into power.d1001 select * from power.d1002",
      `select 'open;${write}`,
    ],
    ...[
      "create table power.made (ts timestamp, v int)",
      "drop table power.plain",
      "alter table power.plain add column x int",
    ],
    ...["delete from power.plain", "create database made", "drop database power", "alter database power keep 100"],
    ...["create user made pass 'Aa1-aaaaaaaa'", "drop user plainuser", "drop topic tp1", "drop stream power.s1"],
    ...["flush database power", "compact database power", "trim database power", "alter local 'debugFlag' '131'"],
    ...["kill query '1:1'", "reset query cache", "balance vgroup", "use power", "set timezone 'UTC'", "analyze x"],
    ...["select nofunc(1)", "select rand(7)", "select * from power.meters into power.made"],
  ];
  let sent = 0;
  for (const text of texts) {
    const told = await refusal(read(guarded, text));
    if (!told.endsWith("Nothing was sent.")) sent += 1;
  }
  // The last text starts as a read, and the server has no such form.
  equal(sent, 1);
  equal(await state(), before);
});

await check("what is admitted there runs: every read of the tree's kinds and the server's own", async () => {
  const guarded = await open({ readOnly: true });
  const texts = [
    ...["show databases", "show power.stables", "show power.tables", "show variables", "show dnodes", "show users"],
    ...[
      "show create table power.meters",
      "show create database power",
      "show tags from power.d1001",
      "desc power.meters",
    ],
    ...[
      "explain select 1",
      "explain analyze select * from power.meters",
      "explain (select 1)",
      "(select 1) union (select 2)",
    ],
    ...["select _wstart, count(*) from power.meters partition by tbname interval(1s) limit 1"],
    ...["select _wstart, count(*) from power.meters partition by tbname state_window(voltage)"],
    ...["select last_row(*) from power.meters", "select tbname, count(*) from power.meters group by tbname"],
    ...["select row_number() over (order by ts) from power.d1001"].filter(() => waits),
    ...["select case when (voltage > 1) then (1) else (2) end from power.meters", "select now, today(), timezone()"],
  ];
  const wrong: string[] = [];
  for (const text of texts) {
    await read(guarded, text).catch((error: Error) => wrong.push(`${text}: ${error.message}`));
  }
  equal(wrong, []);
});

await check("the tree, its counts and its details", async () => {
  const { containers } = await tree(handle, { action: "containers" });
  must(
    containers.some(({ name }: { name: string }) => name === "power"),
    "power is not listed",
  );
  const { counts } = await tree(handle, { action: "count", container: ["power"] });
  must(counts.subtable.count >= 4 && counts.stream.count === 1 && counts.topic.count === 1, JSON.stringify(counts));
  for (const kind of ["supertable", "subtable", "table", "stream", "topic"]) {
    const { objects } = await tree(handle, { action: "list", container: ["power"], kind });
    equal(objects.length, counts[kind].count);
    const { parts } = await source(handle, objects[0].path, kind);
    const unread = parts.filter((part: Loose) => part.unavailable !== undefined);
    equal(unread, []);
  }
  const { detail } = await tree(handle, { action: "describe", path: ["power", "meters"], kind: "supertable" });
  equal([detail.columns.length, detail.indexes.some(({ name }: { name: string }) => name === "idx1")], [6, true]);
  const { details } = await tree(handle, { action: "describeMany", container: ["power"], kind: "subtable" });
  equal(details.length, counts.subtable.count);
});

await check("an odd name is listed, described and shown", async () => {
  const { objects } = await tree(handle, { action: "list", container: ["odd"], kind: "subtable" });
  equal(objects.map(({ name }: { name: string }) => name).sort(), [...input.oddNames].sort());
  for (const { path } of objects) {
    const { detail } = await tree(handle, { action: "describe", path, kind: "subtable" });
    equal(detail.columns.length, 3);
    const { parts } = await source(handle, path, "subtable");
    equal(
      parts.map((part: Loose) => part.unavailable),
      [null, null, null].map(() => undefined),
    );
  }
});

await check("100,000 subtables are counted and listed in part", async () => {
  const { counts } = await tree(handle, { action: "count", container: ["many"] });
  equal(counts.subtable.count, 10_000);
  must(counts.subtable.sampledFrom.includes("of 100,000 subtables"), counts.subtable.sampledFrom);
  equal((await tree(handle, { action: "list", container: ["many"], kind: "subtable" })).objects.length, 10_000);
  const { parts } = await source(handle, ["many", "meters"], "supertable");
  must(JSON.stringify(parts[2]).includes("Only the first 1,000 subtables"), "the subtables");
});

await check("the panels, whole and for a user without the server's figures", async () => {
  const overview = await panel(handle, "overview");
  // The server was started for this check, and not a moment ago.
  const seconds = (Date.now() - Date.parse(overview.startTime)) / 1_000;
  must(seconds > 10 && seconds < 3_600 && overview.uptime !== "N/A", JSON.stringify(overview));
  must(overview.tableCount > 100_000 && overview.databaseSizeBytes > 0, JSON.stringify(overview));
  must(
    (await panel(handle, "storage")).some(({ name }: { name: string }) => name === "big"),
    "big has no size",
  );
  // A statement stays on the list for a moment after its end.
  const running = (await panel(handle, "activeSessions")) as { query: string }[];
  equal(
    running.filter(({ query }) => query.startsWith("SELECT kill_id")),
    [],
  );
  const blind = await open({ as: input.users.blind });
  must((await panel(blind, "overview")).version === input.version, "the overview of the user without them");
  equal(await first(blind, "select 1"), 1);
});

await check("5,000,000 rows are read to the end in bounded memory", async () => {
  const before = process.memoryUsage().rss;
  let most = before;
  const watch = setInterval(() => {
    most = Math.max(most, process.memoryUsage().rss);
  }, 50);
  const { count, rowCount } = await read(handle, "select * from big.meters", { page: { unlimited: true } });
  clearInterval(watch);
  equal([count, rowCount], [5_000_000, 5_000_000]);
  const grown = Math.round((most - before) / 1_048_576);
  must(grown < 600, `the memory grew by ${grown} MiB`);
  const late = await read(handle, "select * from big.meters", { page: { limit: 10, offset: 4_999_995 } });
  equal(late.count, 5);
  return `${grown} MiB more at most`;
});

await check("a kill by somebody else is told as theirs", async () => {
  const sort = "from (select ts, tbname, current from big.meters order by current, phase, ts)";
  const run = refusal(read(handle, waits ? "select sleep(15), 'marked'" : `select count(*), 'marked' ${sort}`));
  // Two more beside it, so that the older server is still at work when its list names the statement.
  const others = waits ? [] : ["1", "2"].map((name) => read(handle, `select count(*), '${name}' ${sort}`));
  let id: unknown;
  for (let tries = 0; id === undefined && tries < 100; tries += 1) {
    await later(50);
    id = await first(
      handle,
      "select kill_id from performance_schema.perf_queries where sql like '%''marked''%' and sql not like '%perf_queries%'",
    );
  }
  if (id === undefined) return "not measured: the statement ended before it was listed";
  const ended = run.then(
    () => true,
    () => true,
  );
  // The server may need more than one, as the package's own stop asks again too.
  while (!(await Promise.race([ended, later(100).then(() => false)]))) {
    await read(handle, `kill query '${String(id)}'`).catch(() => undefined);
  }
  await Promise.all(others);
  equal(await run, "Somebody ended the statement on the server.");
  return undefined;
});

/** A relay to the server with 20 ms each way. */
const relayed = new Set<Socket>();
const relay = createServer((near) => {
  const far = connect(input.port, "127.0.0.1");
  relayed.add(near).add(far);
  const pass = (from: Socket, to: Socket): void => {
    from.on("data", (data) => setTimeout(() => to.write(data), 20));
    from.on("close", () => setTimeout(() => to.destroy(), 20));
    from.on("error", () => {});
  };
  pass(near, far);
  pass(far, near);
});
await new Promise<void>((done) => {
  relay.listen(0, "127.0.0.1", done);
});
const slow = await open({ port: (relay.address() as AddressInfo).port });

type Order = "cancel" | "abort, cancel" | "cancel, abort" | "abort";
const ORDERS: readonly Order[] = ["cancel", "abort, cancel", "cancel, abort", "abort"];

interface Stopped {
  readonly told: string;
  /** What the cancel answered, or undefined where there was none. */
  readonly cancelled: boolean | undefined;
}

/** Runs `statement` and stops it in `order` after a time of up to 300 ms. */
async function stopOne(statement: string, order: Order, runId: string, all: boolean): Promise<Stopped> {
  const controller = new AbortController();
  const page = all ? { unlimited: true } : { limit: 501, offset: 0 };
  const run = read(slow, statement, { page, runId, signal: controller.signal }).then(
    () => "finished",
    (error: Error) => note(error.message),
  );
  await later(Math.random() * 300);
  const cancel = async (): Promise<boolean> => (await impl.console.cancel(slow, { runId }, context())).cancelled;
  if (order.startsWith("abort")) controller.abort(new DOMException("stopped", "AbortError"));
  const cancelled = order === "abort" ? undefined : cancel();
  if (order === "cancel, abort") controller.abort(new DOMException("stopped", "AbortError"));
  return { told: await run, cancelled: await cancelled };
}

const UNSENT = "The statement was cancelled before it was sent.";
const NO_LONGER_READ = "The statement was cancelled, and its rows are no longer read.";
const ENDED = "The server ended the statement. Rows an INSERT had stored by then stay.";
const EACH = 20;
const LANES = 4;
/** The time a close has to reach the server: a read that is no longer read is told so before that. */
const CLOSE_MS = 250;
/** The last moment the server's list says a statement still ran. */
const seenAt = (created: unknown, micros: unknown): number => {
  const at = Date.parse(String(created)) + Number(micros) / 1_000;
  must(Number.isFinite(at), `the list names no time: ${String(created)}, ${String(micros)}`);
  return at;
};

/** Stops 20 runs in each order, and holds what each was told against `truth`. */
async function stopKind(
  kind: string,
  text: (name: string) => string,
  truth: (name: string, told: string) => Promise<void>,
  all = false,
): Promise<string> {
  const counted: Record<string, number> = {};
  const marks: string[] = [];
  const toldAt = new Map<string, number>();
  for (const [at, order] of ORDERS.entries()) {
    let next = 0;
    const lane = async (): Promise<void> => {
      for (; next < EACH;) {
        const name = `x${suffix}_${kind}_${at}_${next}`;
        next += 1;
        marks.push(name);
        const { told, cancelled } = await stopOne(text(name), order, name, all);
        toldAt.set(name, Date.now());
        const known = ["finished", UNSENT, NO_LONGER_READ, ENDED].indexOf(told);
        must(known !== -1, `${order} was told "${told}"`);
        if (cancelled !== undefined) equal([order, told, cancelled], [order, told, known > 0]);
        await truth(name, told);
        const word = ["finished", "unsent", "not read on", "ended there"][known]!;
        counted[word] = (counted[word] ?? 0) + 1;
      }
    };
    await Promise.all(Array.from({ length: LANES }, lane));
  }
  await later(5_000);
  // The list is renewed every few seconds, so one that ended may still be on it: with the time it had run by then.
  const { rows } = await read(
    handle,
    `select sql, create_time, exec_usec from performance_schema.perf_queries where sql like '%x${suffix}\\_${kind}%' and sql not like '%perf_queries%'`,
  );
  const ran = rows.filter(([sql, created, micros]) => {
    const name = marks.find((mark) => new RegExp(`${mark}\\b`).test(String(sql)));
    return name === undefined || seenAt(created, micros) > (toldAt.get(name) ?? 0) + CLOSE_MS;
  });
  equal(ran, []);
  if (rows.length > 0) counted["still listed as they were"] = rows.length;
  equal(marks.length, ORDERS.length * EACH);
  return JSON.stringify(counted);
}

const tableCount = (database: string, name: string): Promise<unknown> =>
  first(
    handle,
    `select count(*) from information_schema.ins_tables where db_name = '${database}' and table_name = '${name}'`,
  );

await check("stops, a read that computes", () =>
  stopKind(
    "compute",
    (name) =>
      waits
        ? `select sleep(15), '${name}'`
        : `select count(*), '${name}' from (select ts, tbname, current from big.meters order by current, phase, ts)`,
    async (_, told) => must(told !== NO_LONGER_READ || !waits, "a computing read was told as one with rows"),
  ),
);
await check("stops, a read with rows", () =>
  stopKind(
    "rows",
    (name) => `select *, '${name}' from big.meters`,
    async (_, told) => must(told !== "finished", "it finished"),
    true,
  ),
);
await check("stops, an INSERT from a SELECT", async () => {
  await read(handle, "drop database if exists stopped");
  await read(handle, "create database stopped vgroups 1 buffer 16 keep 36500");
  for (let order = 0; order < 4; order += 1) {
    for (let at = 0; at < EACH; at += 1) {
      await read(
        handle,
        `create table stopped.x${suffix}_insert_${order}_${at} (ts timestamp, c float, v int, p float)`,
      );
    }
  }
  return stopKind(
    "insert",
    (name) => `insert into stopped.${name} select ts, current, voltage, phase from big.meters order by phase`,
    async (name, told) => {
      const stored = await first(handle, `select count(*) from stopped.${name}`);
      if (told === UNSENT) equal([told, stored], [told, 0]);
      if (told !== ENDED) return;
      await later(300);
      equal(await first(handle, `select count(*) from stopped.${name}`), stored);
    },
  );
});
await check("stops, a CREATE TABLE", () =>
  stopKind(
    "create",
    (name) => `create table stopped.${name} (ts timestamp, v int)`,
    async (name, told) => {
      const made = await tableCount("stopped", name);
      if (told === UNSENT) equal([told, made], [told, 0]);
      if (told === "finished") equal([told, made], [told, 1]);
    },
  ),
);

await check("a user who is not the administrator stops a statement, or is told that it may still run", async () => {
  const plain = await open({ as: input.users.plain });
  const text = waits ? "select sleep(4)" : "select count(*) from (select * from big.meters order by current, phase)";
  const run = refusal(read(plain, text, { runId: "plain" }));
  await later(100);
  const { cancelled } = await impl.console.cancel(plain, { runId: "plain" }, context());
  const told = await run;
  equal([told, cancelled], [told, !told.includes("may still run")]);
  return `${cancelled}, "${told}"`;
});

await check("a result closes while its database is dropped, and the next read says that it is gone", async () => {
  await read(handle, "drop database if exists gone");
  await read(handle, "create database gone vgroups 1 buffer 16 keep 36500");
  await read(handle, "create table gone.t (ts timestamp, c float, v int, p float)");
  await read(handle, "insert into gone.t select ts, current, voltage, phase from big.meters where tbname = 'd1'");
  const { results } = await impl.console.execute(
    handle,
    { statement: "select a.*, b.v from gone.t a, gone.t b where a.ts = b.ts", page: { unlimited: true } },
    context(),
  );
  await read(handle, "drop database gone");
  await results[0].close();
  must((await refusal(read(handle, "select * from gone.t"))).length > 0, "the read of a dropped database");
});

await check("a close ends what runs, and nothing is left on the server", async () => {
  const closing = await open({ readOnly: true });
  const run = refusal(read(closing, "select * from big.meters", { page: { unlimited: true } }));
  await later(100);
  await impl.close(closing, context());
  const closedAt = Date.now();
  equal(await run, "This connection was closed.");
  await later(5_000);
  // One that ended may still be on the list, as in stopKind.
  const { rows } = await read(
    handle,
    "select create_time, exec_usec from performance_schema.perf_queries where sql like 'select * from big.meters%'",
  );
  equal(
    rows.filter(([created, micros]) => seenAt(created, micros) > closedAt + CLOSE_MS),
    [],
  );
});

await check("no password is in anything the package answered", async () => {
  const passwords = [input.admin, input.users.plain, input.users.blind].map(({ password }) => password);
  equal(seen.filter((text) => passwords.some((password) => text.includes(password))).length, 0);
  return `${seen.length} answers`;
});

await read(handle, "drop database if exists stopped");
relay.close();
for (const socket of relayed) socket.destroy();
await impl.close(slow, context());
await impl.close(handle, context());
console.log(`TDengine ${input.version}, ${runtime}: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
