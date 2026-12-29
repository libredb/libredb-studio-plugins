/**
 * The live check's own checks: the package's built bundle against a real server, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (iotdb-live.ts writes it) with the bundle's path, the server's version, port and
 * users and what it was filled with; a server with TLS gets the checks of TLS and of its nanoseconds alone. It prints
 * one line for each check, never a password, and exits with 1 when one failed.
 */
/* oxlint-disable no-await-in-loop -- a check asks one thing after the other. */
import { spawn } from "node:child_process";
import { lookup as resolve } from "node:dns";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;
type Engine = "iotdb" | "iotdbtable";

interface SignIn {
  readonly user: string;
  readonly password: string;
}

interface Input {
  readonly bundle: string;
  readonly version: string;
  readonly port: number;
  readonly admin: SignIn;
  readonly tls?: Readonly<Record<string, string>>;
  readonly users: Readonly<Record<"reader" | "blind", SignIn>>;
  readonly oddNodes: readonly string[];
  readonly oddTables: readonly string[];
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;

const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
const suffix = process.versions.bun === undefined ? "node" : "bun";
const hasTables = input.oddTables.length > 0;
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
  readonly engine?: Engine;
  readonly as?: SignIn;
  readonly port?: number;
  readonly fields?: Readonly<Record<string, string>>;
  readonly tls?: Readonly<Record<string, string>> | null;
  readonly timezone?: string;
  readonly readOnly?: boolean;
}

async function open({
  engine = "iotdb",
  as = input.admin,
  port = input.port,
  fields = {},
  tls = input.tls ?? null,
  timezone,
  readOnly = false,
}: OpenOptions = {}): Promise<Loose> {
  const { handle } = await impl.open({
    ...context(),
    engine,
    connectionId: "live",
    connection: { host: "127.0.0.1", port, ...as, ...fields },
    ...(tls === null ? {} : { tls }),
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
  if (count < 1_000) note(rows.map((row) => row.map((cell) => String(cell).slice(0, 1_000))));
  return { columns: result.columns, rows, count, rowCount: result.rowCount ?? end?.rowCount, warnings };
}

const first = async (handle: Loose, statement: string): Promise<unknown> =>
  (await read(handle, statement)).rows[0]?.[0];
const tree = async (handle: Loose, request: object) => note(await impl.objects.tree(handle, request, context()));
const source = async (handle: Loose, path: string[], kind: string) =>
  note(await impl.objects.source(handle, { path, kind }, context()));
const panel = async (handle: Loose, name: string) =>
  note(await impl.monitoring.panel(handle, { panel: name, limit: 50 }, context()))[name];
const namesOf = (objects: readonly { readonly name: string }[]): string[] => objects.map(({ name }) => name);

/** Reads `statement` to its end and answers how many rows it had and how far the process grew, in MiB. */
async function measured(handle: Loose, statement: string): Promise<{ readonly count: number; readonly grown: number }> {
  const before = process.memoryUsage().rss;
  let most = before;
  const watch = setInterval(() => {
    most = Math.max(most, process.memoryUsage().rss);
  }, 20);
  const { count, rowCount } = await read(handle, statement, { page: { unlimited: true } });
  clearInterval(watch);
  equal(rowCount, count);
  return { count, grown: Math.round((most - before) / 1_048_576) };
}

let handle: Loose;
let tables: Loose;
await check("the administrator opens the connection", async () => {
  handle = await open();
  must(
    (await impl.health(handle, context())).description.startsWith(`Apache IoTDB ${input.version} (`),
    "the health names another version",
  );
  equal(await impl.testConnection.check(handle, context()), { cautions: [] });
  if (hasTables) tables = await open({ engine: "iotdbtable" });
});
if (handle === undefined) process.exit(1);

/** The connections of both models the server has. */
const models: readonly (readonly [Engine, Loose])[] = [
  ["iotdb", handle],
  ...(hasTables ? [["iotdbtable", tables] as const] : []),
];

/** Ends the process with what the checks came to. */
async function finish(): Promise<never> {
  await check("no password is in anything the package answered", async () => {
    const passwords = [input.admin, input.users.reader, input.users.blind].map(({ password }) => password);
    equal(seen.filter((text) => passwords.some((password) => text.includes(password))).length, 0);
    return `${seen.length} answers`;
  });
  for (const [, each] of models) await impl.close(each, context());
  const how = input.tls === undefined ? "" : " with TLS and nanoseconds";
  console.log(`IoTDB ${input.version}${how}, ${runtime}: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

const COMPUTING: Readonly<Record<Engine, (name: string) => string>> = {
  iotdb: (name) => `select count(i) as ${name} from root.big.d1 group by ([0, 3000000000), 1ms) having count(i) > 5`,
  iotdbtable: (name) => `select count(*) as ${name} from big.n a, big.n b, big.n c where a.i + b.i + c.i = -1`,
};

if (input.tls !== undefined) {
  const { tls } = input;
  await check(
    "a client without a certificate, one that trusts another authority and one in the clear are told",
    async () => {
      const { clientCert: _cert, clientKey: _key, ...without } = tls;
      if (hasTables) {
        must((await refusal(open({ tls: without }))).includes("client certificate"), "the certificate of the client");
      } else await impl.close(await open({ tls: without }), context());
      const { caCert: _ca, ...untrusting } = tls;
      must((await refusal(open({ tls: untrusting }))).includes("does not trust"), "the authority");
      must((await refusal(open({ tls: null }))).includes("speaks TLS on this port"), "the clear");
    },
  );
  await check("times of nanoseconds are read whole, before 1970 too", async () => {
    await read(handle, `insert into root.nano.${suffix}(time, a) values (1798562843570123456, 1), (-1, 2)`);
    const { rows } = await read(handle, `select a from root.nano.${suffix}`);
    equal(
      rows.map(([time]) => time),
      ["1969-12-31T23:59:59.999999999Z", "2026-12-29T16:47:23.570123456Z"],
    );
    if (hasTables) {
      const nano = await first(tables, "select cast(1798562843570123456 as timestamp)");
      equal(nano, "2026-12-29T16:47:23.570123456Z");
    }
  });
  await check("a stop goes over TLS too", async () => {
    const text = "select count(s1) from root.odd.** group by ([0, 3000000000), 1ns) having count(s1) > 5";
    const run = refusal(read(handle, text, { runId: "tls" }));
    await later(200);
    equal(await impl.console.cancel(handle, { runId: "tls" }, context()), { cancelled: true });
    equal(await run, "The server ended the statement.");
  });
  await finish();
}

await check("a wrong password, database or zone is told as one", async () => {
  equal(
    await refusal(open({ as: { user: input.admin.user, password: "Wrong-Pass-1" } })),
    "The server refused the user name or the password.",
  );
  must((await refusal(open({ timezone: "No/Where" }))).includes("No/Where"), "the zone");
  must((await refusal(open({ tls: { mode: "require" } }))).includes("does not speak TLS"), "a server without TLS");
  if (hasTables) {
    const told = await refusal(open({ engine: "iotdbtable", fields: { database: "nowhere" } }));
    equal(told, "The database nowhere does not exist, or this user may not see it.");
  } else {
    equal(
      await refusal(open({ engine: "iotdbtable" })),
      `This server is IoTDB ${input.version}, which has no table model. Use the connection type Apache IoTDB.`,
    );
  }
});

await check("a time without a zone is read in the connection's", async () => {
  // The server takes the offset a zone has today for every day, so zones of one offset are asked about here.
  const there = await open({ timezone: "Asia/Kolkata" });
  await read(there, `insert into root.zone.${suffix}(time, a) values (2026-07-01T12:00:00, 1)`);
  equal(await first(handle, `select a from root.zone.${suffix}`), "2026-07-01T06:30:00.000Z");
  if (!hasTables) return;
  const table = await open({ engine: "iotdbtable", timezone: "Asia/Tokyo" });
  await read(tables, "create database if not exists zone");
  await read(tables, `create table if not exists zone.${suffix} (time timestamp time, a int32 field)`);
  await read(table, `insert into zone.${suffix} (time, a) values (2026-07-01T12:00:00, 1)`);
  equal(await first(tables, `select time from zone.${suffix}`), "2026-07-01T03:00:00.000Z");
});

await check("a row of every type, in each model", async () => {
  for (const [engine, each] of models) {
    const from = engine === "iotdb" ? "root.plant.types" : "plant.types order by time";
    const { columns, rows } = await read(each, `select * from ${from}`);
    const at = (name: string): number => columns.findIndex((column) => column.name.split(".").at(-1) === name);
    const cells = (row: number, ...names: string[]) => names.map((name) => rows[row]?.[at(name)]);
    equal(cells(0, "s_boolean", "s_int32", "s_int64", "s_double", "s_text", "s_date"), [
      ...[true, 2_147_483_647, "9223372036854775807", 1.7976931348623157e308, "é 𝄞 日本", "2026-02-28"],
    ]);
    equal(cells(1, "s_int64", "s_float", "s_text", "s_date", "s_timestamp"), [
      ...["-9223372036854775808", 0.1, "", "1000-01-01", "1969-12-31T23:59:59.999Z"],
    ]);
    equal([...((rows[0]?.[at("s_blob")] ?? []) as Uint8Array)], [0, 255, 16]);
  }
});

await check("a page and the next one, and a plan", async () => {
  for (const [engine, each] of models) {
    const text = engine === "iotdb" ? "select temperature from root.plant.line1.pump1" : "select time from plant.pumps";
    const page = async (limit: number, offset: number) => (await read(each, text, { page: { limit, offset } })).count;
    equal([await page(2, 0), await page(2, 2), await page(2, 4)], [2, 1, 0]);
    must((await read(each, text, { plan: true })).count > 0, "the plan has no row");
  }
});

await check("a statement the server refuses is told in its words", async () => {
  must((await refusal(read(handle, "selec 1"))).includes("(code 700)"), "the words");
  // A comment of the editor's is none to this model, and is sent as space.
  equal((await read(handle, "select temperature -- the first\nfrom root.plant.line1.pump1;")).count, 3);
  if (!hasTables) return;
  must((await refusal(read(tables, "select * from pumps"))).includes("(code"), "no database");
  const own = await open({ engine: "iotdbtable", fields: { database: "plant" } });
  equal((await read(own, "select * from pumps; -- all")).count, 3);
});

/** What a write would change, as text. */
async function state(): Promise<string> {
  const texts: (readonly [Loose, string])[] = [
    ...["show databases", "show ttl on root.**", "list user", "list role", "show functions", "show triggers"].map(
      (text) => [handle, text] as const,
    ),
    ...["show timeseries root.plant.**", "show timeseries root.odd.**", "count devices root.**"].map(
      (text) => [handle, text] as const,
    ),
    [handle, "select count(*) from root.plant.** align by device"],
    ...["show databases", "show tables details from plant", "select count(*) from plant.pumps"].map(
      (text) => [tables, text] as const,
    ),
  ];
  const answers: unknown[] = [];
  for (const [each, text] of texts) {
    if (each !== undefined) answers.push((await read(each, text)).rows.map((row) => row.map(String)).toSorted());
  }
  return JSON.stringify(answers);
}

const WRITES: Readonly<Record<Engine, readonly string[]>> = {
  iotdb: [
    "insert into root.plant.line1.pump1(time, temperature) values (9, 9)",
    "select 1; delete from root.plant.**",
    "/* x */ delete from root.plant.**",
    "explain delete from root.plant.**",
    "select temperature into root.plant.made(a) from root.plant.line1.pump1",
    "explain analyze select temperature into root.plant.made(a) from root.plant.line1.pump1",
    "select 'open; delete from root.plant.**",
    "create timeseries root.plant.made.a INT32",
    "create database root.made",
    "delete database root.plant",
    "delete timeseries root.plant.**",
    "debug delete from root.plant.**",
    // The server ends a number by itself, so each of these is a SELECT ... INTO.
    "select temperature*1e+5into root.plant.glued.abs(a) from root.plant.line1.pump1",
    "select temperature > 2020-01-01into root.plant.glued.abs(b) from root.plant.line1.pump1",
    "select temperature > 2020-01-01T00:00:00INTO root.plant.glued.abs(c) from root.plant.line1.pump1",
    "debug delete timeseries root.plant.**",
    "debug drop database root.plant",
    "drop timeseries root.plant.**",
    "alter timeseries root.plant.line1.pump1.temperature add tags a=b",
    "set ttl to root.plant.** 1",
    "unset ttl from root.plant.**",
    "create user made 'Aa1-aaaaaaaa'",
    "drop user blind",
    "create role made",
    "grant all on root.** to user blind",
    "revoke read on root.** from user reader",
    "create function f as 'no.Such'",
    "create trigger t stateless before insert on root.plant.** as 'no.Such'",
    "flush",
    "full merge",
    "clear cache",
    "start repair data",
    "load '/nowhere'",
    "kill query '20200101_000000_00001_1'",
    "create continuous query q begin select count(a) into root.made.x(a) from root.plant.x group by (1m) end",
    "select nofunc(temperature) from root.plant.line1.pump1",
  ],
  iotdbtable: [
    "insert into plant.pumps (time, line, pump, temperature) values (9, 'l1', 'p1', 1)",
    "select 1; drop table plant.pumps",
    "explain analyze insert into plant.pumps select * from plant.pumps",
    "update plant.pumps set vendor = 'x'",
    "delete from plant.pumps",
    "delete devices from plant.pumps",
    "debug delete from plant.pumps",
    "debug drop table plant.pumps",
    "create table plant.made (a int32 field)",
    "alter table plant.pumps add column x int32 field",
    "comment on table plant.pumps is 'x'",
    "drop table plant.pumps",
    "drop view plant.pumps_of_tree",
    "create database made",
    "alter database plant set properties ttl=1",
    "drop database plant",
    "create user made 'Aa1-aaaaaaaa'",
    "drop user blind",
    "grant select on any to user blind",
    "execute immediate 'drop table plant.pumps'",
    "prepare p from drop table plant.pumps",
    "use plant",
    "set sql_dialect=tree",
    "flush",
    "kill all queries",
    "\u017felect 1",
    "select nofunc(1)",
  ],
};

await check("a read-only connection changes nothing", async () => {
  const before = await state();
  let texts = 0;
  for (const [engine] of models) {
    const guarded = await open({ engine, readOnly: true });
    for (const text of WRITES[engine]) {
      const told = await refusal(read(guarded, text));
      must(told.endsWith("Nothing was sent."), `${text}: ${told}`);
      must((await refusal(read(guarded, text, { plan: true }))).endsWith("Nothing was sent."), `a plan of ${text}`);
      texts += 1;
    }
  }
  equal(await state(), before);
  return `${texts} texts`;
});

const ADMITTED: Readonly<Record<Engine, readonly string[]>> = {
  iotdb: [
    ...[
      "show version",
      "show databases",
      "show devices root.plant.**",
      "show child paths root.plant",
      "show functions",
    ],
    ...["show timeseries root.** where tags(unit) = 'C'", "count timeseries root.** group by level=1", "list user"],
    ...["show queries", "show variables", "show cluster", "show data regions", "show ttl on root.**"],
    "select last temperature from root.plant.**",
    "select count(temperature) from root.plant.line1.pump1 group by ([0, 100), 10ms) having (count(temperature) > 1)",
    "select count(temperature) from root.plant.line1.pump1 group by ([0, 100), 10ms) fill (previous)",
    "select count(temperature) from root.plant.** group by tags(unit)",
    "select count(temperature) from root.plant.line1.pump1 group by variation(temperature, 5)",
    "select count(temperature) from root.plant.line1.pump1 group by condition(temperature > 20, keep >= 1)",
    "select count(temperature) from root.plant.line1.pump1 group by session(1d)",
    "select count(temperature) from root.plant.line1.pump1 group by count(temperature, 2)",
    "select temperature from root.plant.line1.pump1 where temperature not in (20.5) and (time > 1 or time < 1)",
    "select temperature from root.plant.** where (temperature > 1) and (time < now()) align by device",
    "select case when temperature > 21 then 1 else 2 end from root.plant.line1.pump1",
    "select sin(temperature), `cos`(temperature), top_k(temperature, 'k'='2') from root.plant.line1.pump1",
    "select max_value(temperature) - min_value(temperature) from root.plant.line1.pump1",
    "explain select temperature from root.plant.line1.pump1",
    "explain analyze verbose select temperature from root.plant.line1.pump1",
  ],
  iotdbtable: [
    ...["show version", "show databases", "show tables details from plant", "desc plant.pumps details", "show queries"],
    ...["count devices from plant.pumps", "show devices from plant.pumps", "show functions", "list user"],
    "table plant.pumps",
    "from plant.pumps select line",
    "((select line from plant.pumps limit 1)) union all (select 'x')",
    "with x as (select line from plant.pumps) select * from x",
    "select date_bin(1d, time) as d, count(*) from plant.pumps group by 1",
    "select date_bin_gapfill(1ms, time) as d, avg(temperature) from plant.pumps where time between 1 and 3 group by 1",
    "select line, count(*) from plant.pumps group by grouping sets ((line))",
    "select rank() over (partition by line order by time) from plant.pumps",
    "select sum(temperature) over (order by time rows between 1 preceding and current row) from plant.pumps",
    "select cast(time as string), if(temperature > 20, 1, 2), coalesce(vendor, 'x') from plant.pumps",
    "select extract(year from time) from plant.pumps where line in ('l1') and exists (select 1 from plant.types)",
    "select * from hop(data => table(plant.pumps), timecol => 'time', slide => 1ms, size => 2ms)",
    "select case when (temperature > 20) then (1) else (2) end from plant.pumps",
    "explain select 1",
    "explain (select 1)",
    "explain analyze verbose select * from plant.pumps",
    "explain analyze (select 1)",
    "explain (format json) select * from plant.pumps",
    "explain analyze verbose (format text) select * from plant.pumps",
    "select columns(*) from plant.pumps",
    "select max(columns('^t.*')) from plant.pumps where line in (try_cast('l1' as string))",
    "select * from plant.pumps match_recognize (partition by line order by time measures match_number() as n, rpr_last(b.temperature) as t pattern (a b*) define b as b.temperature > prev(b.temperature)) as m",
  ],
};

await check("what is admitted there runs", async () => {
  const wrong: string[] = [];
  let texts = 0;
  for (const [engine] of models) {
    const guarded = await open({ engine, readOnly: true });
    for (const text of ADMITTED[engine]) {
      texts += 1;
      await read(guarded, text).catch((error: Error) => wrong.push(`${text}: ${error.message}`));
    }
  }
  equal(wrong, []);
  return `${texts} texts`;
});

/** The forms of TAGS that filter a list of series, by how many series of the one with this tag each answers. */
const TAG_FILTERS: readonly (readonly [text: string, series: number])[] = [
  ["show timeseries root.plant.** where tags(unit) = 'C'", 1],
  ["show timeseries root.plant.** where tags(unit) == 'C'", 1],
  ["show timeseries root.plant.** where tags(unit) = C", 1],
  ["show timeseries root.plant.** where tags('unit') = 'C'", 1],
  ["show timeseries root.plant.** where tags(`x y`) contains 'b'", 1],
  ["show timeseries root.plant.** where tags(unit) contains 'C' limit 5", 1],
  ["show timeseries root.plant.** where tags(unit) = 'C' limit 5 offset 1", 0],
  ["show timeseries root.plant.** where tags(unit) = limit", 0],
  ["show latest timeseries root.plant.** where tags(unit) = 'C'", 1],
  ["count timeseries root.plant.** where tags(unit) = 'C'", 1],
  ["count timeseries root.plant.** where tags(unit) contains 'C' group by level = 1", 1],
];
/** Those in which the server could read TAGS as a function, or that hold more than one filter. */
const NO_TAG_FILTERS: readonly string[] = [
  "= 1.5",
  "= -1",
  "= b.c",
  "= b + 1",
  "!= 'C'",
  "> 1",
  "",
  "in ('C')",
  "= 'C' and tags(unit) = 'C'",
  "= 'C' and time > 1",
  "= 'C' time > 1",
].map((rest) => `show timeseries root.plant.** where tags(unit) ${rest}`);

await check("a filter by a tag is one for the server, and any other text with TAGS is not sent", async () => {
  const guarded = await open({ readOnly: true });
  const tagged = "root.plant.line1.pump1.temperature";
  must((await read(guarded, "show timeseries root.plant.**")).count > 1, "one series alone");
  for (const [text, series] of TAG_FILTERS) {
    const { columns, rows } = await read(guarded, text);
    if (text.startsWith("count")) {
      const at = columns.findIndex(({ name }) => name.startsWith("count("));
      equal([text, rows.reduce((sum, row) => sum + Number(row[at]), 0)], [text, series]);
    } else equal([text, rows.map(([name]) => name)], [text, Array(series).fill(tagged)]);
  }
  for (const text of [...NO_TAG_FILTERS, "show devices root.plant.** where tags(unit) = 'C'"]) {
    must((await refusal(read(guarded, text))).endsWith("Nothing was sent."), text);
  }
  return `${TAG_FILTERS.length} sent, ${NO_TAG_FILTERS.length + 1} not`;
});

await check("a delete of a series whose name ends in a wide space leaves the one without", async () => {
  const device = `root.space.${suffix}`;
  const names = async () => (await read(handle, `show timeseries ${device}.*`)).rows.map(([name]) => String(name));
  for (const name of ["a", "a\u3000"]) await read(handle, `create timeseries ${device}.${name} INT32`);
  equal((await names()).length, 2);
  await read(handle, `delete timeseries ${device}.a\u3000 \n`);
  equal(await names(), [`${device}.a`]);
  await read(handle, `delete timeseries ${device}.a`);
});

await check("the tree, its counts and its details", async () => {
  const { containers } = await tree(handle, { action: "containers" });
  const paths = namesOf(containers);
  for (const path of ["root.plant", "root.plant.line1", "root.plant.line1.pump1", "root.huge.g"]) {
    must(paths.includes(path), `${path} is not listed`);
  }
  const container = ["root.plant.line1"];
  equal((await tree(handle, { action: "count", container })).counts.device.count, 2);
  equal(namesOf((await tree(handle, { action: "list", container, kind: "device" })).objects), ["pump1", "pump2"]);
  equal((await tree(handle, { action: "describeMany", container, kind: "device" })).details.length, 2);
  const branch = await open({ fields: { database: "root.plant.line1" } });
  equal(namesOf((await tree(branch, { action: "containers" })).containers), [
    "root.plant.line1",
    "root.plant.line1.pump1",
  ]);
  if (!hasTables) return;
  const { counts } = await tree(tables, { action: "count", container: ["plant"] });
  equal([counts.table.count, counts.view.count], [2, 1]);
  for (const kind of ["table", "view"]) {
    const { objects } = await tree(tables, { action: "list", container: ["plant"], kind });
    for (const { path } of objects) {
      const { parts } = await source(tables, path, kind);
      equal(
        parts.filter((part: Loose) => part.unavailable !== undefined),
        [],
      );
    }
  }
  equal((await tree(tables, { action: "describeMany", container: ["plant"], kind: "table" })).details.length, 2);
});

await check("an odd name is listed, described and shown", async () => {
  const sorted = (names: readonly string[]) => [...names].toSorted();
  for (const [each, container, kind, expected] of [
    [handle, "root.odd", "device", [...input.oddNodes, "names"]],
    [tables, "odd", "table", input.oddTables],
  ] as const) {
    if (each === undefined) continue;
    const { objects } = await tree(each, { action: "list", container: [container], kind });
    equal(sorted(namesOf(objects)), sorted(expected));
    for (const { path } of objects) {
      const { detail } = await tree(each, { action: "describe", path, kind });
      if (path[1] === "names") equal(sorted(namesOf(detail.columns.slice(1))), sorted(input.oddNodes));
      else equal(detail.columns.length, kind === "device" ? 2 : 3);
      const { parts } = await source(each, path, kind);
      equal(
        parts.filter((part: Loose) => part.unavailable !== undefined),
        [],
      );
    }
  }
  return `${input.oddNodes.length + input.oddTables.length} names`;
});

await check("100,000 devices are counted and listed in part", async () => {
  const container = ["root.huge.g"];
  const { counts } = await tree(handle, { action: "count", container });
  equal(counts.device.count, 10_000);
  must(counts.device.sampledFrom.includes("of 100,000 devices"), counts.device.sampledFrom);
  equal((await tree(handle, { action: "list", container, kind: "device" })).objects.length, 10_000);
});

await check("the panels, whole and for a user without rights", async () => {
  const told: string[] = [];
  for (const [engine, each] of models) {
    const overview = await panel(each, "overview");
    equal([overview.version, overview.tableCount > 10], [input.version, true]);
    must(
      overview.metrics.some(({ id, value }: Loose) => id === "nodes" && value === 2),
      JSON.stringify(overview.metrics),
    );
    const storage = await panel(each, "storage");
    told.push(`${engine}: ${storage.length} databases with a size`);
    const running = (await panel(each, "activeSessions")) as { query: string }[];
    equal(running, []);
    const blind = await open({ engine, as: input.users.blind });
    equal((await panel(blind, "overview")).version, input.version);
  }
  return told.join(", ");
});

await check("a user who may read reads, and a write is told as not theirs", async () => {
  const reader = await open({ as: input.users.reader });
  equal((await read(reader, "select temperature from root.plant.line1.pump1")).count, 3);
  must(
    (await refusal(read(reader, "insert into root.plant.line1.pump1(time, temperature) values (9, 9)"))).includes(
      "(code 803)",
    ),
    "the write",
  );
  if (!hasTables) return;
  const table = await open({ engine: "iotdbtable", as: input.users.reader });
  equal((await read(table, "select * from plant.pumps")).count, 3);
  must((await refusal(read(table, "delete from plant.pumps"))).includes("(code 803)"), "the delete");
});

await check("1,500,000 rows and rows of 1 MB are read to the end in bounded memory", async () => {
  const many = await measured(handle, "select * from root.big.d1");
  equal(many.count, 1_500_000);
  const wide = await measured(handle, "select t from root.wide.d");
  equal(wide.count, 60);
  must(many.grown < 500 && wide.grown < 500, `the memory grew by ${many.grown} and ${wide.grown} MiB`);
  const late = await read(handle, "select * from root.big.d1", { page: { limit: 10, offset: 1_499_995 } });
  equal(late.count, 5);
  return `${many.grown} and ${wide.grown} MiB more at most`;
});

/** The statements the server lists whose text holds `part`, the listing itself left out. */
async function listed(part: string): Promise<string[]> {
  const statements: string[] = [];
  for (const [, each] of models) {
    const { columns, rows } = await read(each, "show queries");
    const at = columns.findIndex(({ name }) => name.toLowerCase() === "statement");
    statements.push(...rows.map((row) => String(row[at])).filter((text) => text.includes(part)));
  }
  return [...new Set(statements)];
}

await check("a kill by somebody else is told as theirs", async () => {
  const run = refusal(read(handle, COMPUTING.iotdb(`other${suffix}`)));
  let id: unknown;
  for (let tries = 0; id === undefined && tries < 100; tries += 1) {
    await later(20);
    const { columns, rows } = await read(handle, "show queries");
    const at = (name: string) => columns.findIndex((column) => column.name === name);
    id = rows.find((row) => String(row[at("Statement")]).includes(`other${suffix}`))?.[at("QueryId")];
  }
  await read(handle, `kill query '${String(id)}'`);
  equal(await run, "Somebody ended the statement on the server.");
});

/** A relay to the server with 20 ms each way. */
const relayed = new Set<Socket>();
const relay = createServer((near) => {
  const far = connect(input.port, "127.0.0.1");
  relayed.add(near).add(far);
  for (const [from, to] of [
    [near, far],
    [far, near],
  ] as const) {
    from.on("data", (data) => setTimeout(() => to.write(data), 20));
    from.on("close", () => setTimeout(() => to.destroy(), 20));
    from.on("error", () => {});
  }
});
await new Promise<void>((done) => {
  relay.listen(0, "127.0.0.1", done);
});

const ORDERS = ["cancel", "abort, cancel", "cancel, abort", "abort"] as const;
type Order = (typeof ORDERS)[number];

interface Stopped {
  readonly told: string;
  /** What the cancel answered, or undefined where there was none. */
  readonly cancelled: boolean | undefined;
}

/** Runs `statement` and stops it in `order` after a time of up to `within` ms. */
async function stopOne(
  slow: Loose,
  statement: string,
  { order, runId, all, within }: { order: Order; runId: string; all: boolean; within: number },
): Promise<Stopped> {
  const controller = new AbortController();
  const page = all ? { unlimited: true } : { limit: 501, offset: 0 };
  const run = read(slow, statement, { page, runId, signal: controller.signal }).then(
    () => "finished",
    (error: Error) => note(error.message),
  );
  await later(Math.random() * within);
  const cancel = async (): Promise<boolean> => (await impl.console.cancel(slow, { runId }, context())).cancelled;
  if (order.startsWith("abort")) controller.abort(new DOMException("stopped", "AbortError"));
  const cancelled = order === "abort" ? undefined : cancel();
  if (order === "cancel, abort") controller.abort(new DOMException("stopped", "AbortError"));
  return { told: await run, cancelled: await cancelled };
}

const UNSENT = "The statement was cancelled before it was sent.";
const NO_LONGER_READ = "The statement was cancelled, and its rows are no longer read.";
const ENDED = "The server ended the statement.";
const STAYS = " Rows it stored stay.";
const EACH = 20;
const LANES = 4;

interface Kind {
  readonly engine: Engine;
  readonly text: (name: string) => string;
  /** Holds what a run was told against what the server has. */
  readonly truth?: (name: string, told: string) => Promise<void>;
  readonly writes?: true;
  readonly all?: true;
  readonly within?: number;
}

/** Stops 20 runs in each order; afterwards none of them may be on the server's list. */
async function stopKind(kind: string, { engine, text, truth, writes, all, within = 300 }: Kind): Promise<string> {
  const slow = await open({ engine, port: (relay.address() as AddressInfo).port });
  const counted: Record<string, number> = {};
  const stays = writes === true ? STAYS : "";
  const known = ["finished", UNSENT, `${NO_LONGER_READ}${stays}`, `${ENDED}${stays}`];
  for (const [at, order] of ORDERS.entries()) {
    let next = 0;
    const lane = async (): Promise<void> => {
      for (; next < EACH;) {
        const name = `x${suffix}_${kind}_${at}_${next}`;
        next += 1;
        const { told, cancelled } = await stopOne(slow, text(name), { order, runId: name, all: all === true, within });
        const place = known.indexOf(told);
        must(place !== -1, `${order} was told "${told}"`);
        if (cancelled !== undefined) equal([order, told, cancelled], [order, told, place > 0]);
        // What was told as over is not on the list, asked at once.
        if (place !== 2) equal([told, await listed(name)], [told, []]);
        await truth?.(name, told);
        const word = ["finished", "unsent", "not read on", "ended there"][place]!;
        counted[word] = (counted[word] ?? 0) + 1;
      }
    };
    await Promise.all(Array.from({ length: LANES }, lane));
  }
  await later(300);
  equal(await listed(`x${suffix}_${kind}`), []);
  await impl.close(slow, context());
  return JSON.stringify(counted);
}

for (const [engine] of models) {
  await check(`stops, a read that computes, ${engine}`, () => stopKind("compute", { engine, text: COMPUTING[engine] }));
  await check(`stops, a read with rows, ${engine}`, () =>
    stopKind("rows", {
      engine,
      text: (name) =>
        engine === "iotdb"
          ? `select i as ${name}, f, t, b from root.big.d1`
          : `select a.i as ${name}, b.s from big.n a, big.n b`,
      truth: async (_, told) => must(told !== "finished", "it finished"),
      all: true,
    }),
  );
}

/** A batch the server had begun comes in behind the end; after that nothing does, and nothing where it was unsent. */
const storedAs =
  (each: Loose, countOf: (name: string) => string) =>
  async (name: string, told: string): Promise<void> => {
    const stored = async () => Number((await first(each, countOf(name))) ?? 0);
    if (told === UNSENT) equal([told, await stored()], [told, 0]);
    if (told !== `${ENDED}${STAYS}`) return;
    await later(300);
    const before = await stored();
    await later(300);
    equal([told, await stored()], [told, before]);
  };

await check("stops, a SELECT ... INTO", async () => {
  const told = await stopKind("into", {
    engine: "iotdb",
    text: (name) => `select i, f, t, b into root.sink.${name}(a, b, c, e) from root.big.d1 where time < 500000`,
    truth: storedAs(handle, (name) => `select count(b) from root.sink.${name}`),
    writes: true,
    within: 200,
  });
  await read(handle, "delete database root.sink");
  return told;
});
if (hasTables) {
  await check("stops, an INSERT ... SELECT", async () => {
    await read(tables, "create database if not exists sink");
    for (const order of ORDERS.keys()) {
      for (let at = 0; at < EACH; at += 1) {
        const name = `x${suffix}_insert_${order}_${at}`;
        await read(tables, `create table sink.${name} (time timestamp time, a string tag, i int64 field)`);
      }
    }
    const told = await stopKind("insert", {
      engine: "iotdbtable",
      text: (name) =>
        `insert into sink.${name} (time, a, i) select cast(a.i * 3000 + b.i as timestamp), a.tag, b.i from big.n a, big.n b where a.i < 1000`,
      truth: storedAs(tables, (name) => `select count(*) from sink.${name}`),
      writes: true,
    });
    await read(tables, "drop database sink");
    return told;
  });
}

await check("two connections of one user with the same text never end each other's", async () => {
  const other = await open();
  const text = COMPUTING.iotdb(`same${suffix}`);
  for (let round = 0; round < 10; round += 1) {
    const mine = refusal(read(handle, text, { runId: "same" }));
    const theirs = refusal(read(other, text, { runId: "same" }));
    let isOver = false;
    void theirs.then(() => {
      isOver = true;
    });
    await later(100);
    equal(await impl.console.cancel(handle, { runId: "same" }, context()), { cancelled: true });
    equal(await mine, ENDED);
    await later(100);
    equal([isOver, (await listed(`same${suffix}`)).length], [false, 1]);
    equal(await impl.console.cancel(other, { runId: "same" }, context()), { cancelled: true });
    equal(await theirs, ENDED);
  }
});

/**
 * A relay whose sockets hold little, which node:net has no setting for: this machine's own would take the whole request
 * in at once. It stops reading for a second once 100,000 bytes of a client went by, and says so.
 */
const NARROW = `
import socket, sys, threading, time
listener = socket.socket()
listener.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
listener.setsockopt(socket.IPPROTO_TCP, socket.TCP_MAXSEG, 536)
listener.bind(("127.0.0.1", 0))
listener.listen()
print(listener.getsockname()[1], flush=True)
def back(server, client):
    try:
        while data := server.recv(65536): client.sendall(data)
    except OSError: pass
def forth(client):
    server = socket.create_connection(("127.0.0.1", int(sys.argv[1])))
    threading.Thread(target=back, args=(server, client), daemon=True).start()
    seen, held = 0, False
    try:
        while data := client.recv(65536):
            server.sendall(data)
            seen += len(data)
            if seen > 100000 and not held:
                held = True
                print("held", flush=True)
                time.sleep(1)
    except OSError: pass
    server.close()
while True: threading.Thread(target=forth, args=(listener.accept()[0],), daemon=True).start()
`;

await check("a statement of 1 MiB that was stopped while a part of it was sent is not carried out", async () => {
  await read(handle, `delete timeseries root.half.${suffix}.*`).catch(() => {});
  await read(handle, `create timeseries root.half.${suffix}.t TEXT`);
  const relay = spawn("python3", ["-c", NARROW, String(input.port)], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    const said = async (): Promise<string> => {
      const [data] = (await once(relay.stdout, "data", { signal: AbortSignal.timeout(5_000) })) as [Buffer];
      return data.toString().trim();
    };
    const slow = await open({ port: Number(await said()) });
    for (let round = 0; round < 5; round += 1) {
      const text = `insert into root.half.${suffix}(time, t) values (${round}, '${"x".repeat(1_040_000)}')`;
      const isHeld = said();
      const run = refusal(read(slow, text, { runId: "half" }));
      equal(await isHeld, "held");
      equal(await impl.console.cancel(slow, { runId: "half" }, context()), { cancelled: true });
      equal(await run, UNSENT);
    }
    await later(1_500);
    equal(Number(await first(handle, `select count(t) from root.half.${suffix}`)), 0);
  } finally {
    relay.kill();
  }
});

await check("a user with few rights stops their statement, or is told that it goes on", async () => {
  const told: string[] = [];
  for (const [engine] of models.slice(0, 1)) {
    const reader = await open({ engine, as: input.users.reader });
    const run = refusal(read(reader, COMPUTING[engine](`few${suffix}`), { runId: "few" }));
    await later(200);
    const { cancelled } = await impl.console.cancel(reader, { runId: "few" }, context());
    const sentence = await run;
    if (cancelled) equal([sentence, await listed(`few${suffix}`)], [ENDED, []]);
    else must(sentence.startsWith("This user may not end statements on this server."), sentence);
    told.push(`${cancelled}, "${sentence}"`);
    // The one that goes on is ended by the administrator, so that no later check meets it.
    const { columns, rows } = await read(handle, "show queries");
    const at = (name: string) => columns.findIndex((column) => column.name === name);
    for (const row of rows.filter((each) => String(each[at("Statement")]).includes(`few${suffix}`))) {
      await read(handle, `kill query '${String(row[at("QueryId")])}'`);
    }
  }
  return told.join("; ");
});

await check("a close ends what is read, and nothing is left on the server", async () => {
  const closing = await open({ readOnly: true });
  const run = refusal(read(closing, `select i as closed${suffix} from root.big.d1`, { page: { unlimited: true } }));
  await later(150);
  await impl.close(closing, context());
  must((await run).startsWith("This connection was closed."), await run);
  await later(500);
  equal(await listed(`closed${suffix}`), []);
});

relay.close();
for (const socket of relayed) socket.destroy();
await finish();
