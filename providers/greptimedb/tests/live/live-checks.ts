/**
 * The live check's own checks: the package's built bundle against a real server, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (greptimedb-live.ts writes it) with the bundle's path and the server. It prints one
 * line for each check, never a password, and exits with 1 when one failed. What a stopped statement came to is read
 * from the server itself, over a connection with 20 ms each way, never from what the package says.
 */
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { createServer, connect, type AddressInfo, type Socket } from "node:net";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface SignIn {
  readonly user: string;
  readonly password: string;
}

interface Input extends SignIn {
  readonly bundle: string;
  readonly version: string;
  readonly port: number;
  readonly reader: SignIn;
  /** How often each kind of statement is stopped in each order. */
  readonly stops: number;
  /** One statement of every kind that a read-only connection sends, and of every kind that it does not. */
  readonly reads: readonly string[];
  readonly writes: readonly string[];
  /** The functions the package knows as acting, and those it knows as reading. */
  readonly acting: readonly string[];
  readonly reading: readonly string[];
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

async function open({
  port = input.port,
  user = input.user,
  password = input.password,
  readOnly = false,
  refuseWrites = false,
} = {}): Promise<Loose> {
  const { handle } = await impl.open({
    ...context(),
    engine: "greptimedb",
    connectionId: "live",
    connection: { host: "127.0.0.1", port, user, password },
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: {
      readOnly,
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

const authorization = `Basic ${btoa(`${input.user}:${input.password}`)}`;

/** One statement of the check itself, to look at what the package left behind. */
async function asked(sql: string): Promise<{ readonly status: number; readonly text: string }> {
  const response = await fetch(`http://127.0.0.1:${input.port}/v1/sql?db=public`, {
    method: "POST",
    headers: { authorization },
    body: new URLSearchParams({ sql }),
  });
  return { status: response.status, text: await response.text() };
}

/** `asked` for a statement that has to succeed, with its rows. */
async function ask(sql: string): Promise<unknown[][]> {
  const { status, text } = await asked(sql);
  if (status !== 200) throw new Error(`${sql} answered ${text.slice(0, 300)}`);
  return (JSON.parse(text) as { output: { records?: { rows: unknown[][] } }[] }).output[0]?.records?.rows ?? [];
}

/** Everything a statement of the editor could have changed, as one text. */
async function state(): Promise<string> {
  const parts: string[] = [];
  for (const sql of [
    "SELECT schema_name, options FROM information_schema.schemata ORDER BY schema_name",
    "SELECT table_schema, table_name, table_id, table_type, engine, table_comment, create_options FROM information_schema.tables WHERE table_schema NOT IN ('information_schema', 'greptime_private') ORDER BY table_id",
    "SELECT table_schema, table_name, column_name, data_type, column_key, column_default, column_comment FROM information_schema.columns WHERE table_schema IN ('shop', 'public', 'my-db') ORDER BY table_schema, table_name, ordinal_position",
    "SELECT table_name, view_definition FROM information_schema.views WHERE table_schema = 'shop' ORDER BY table_name",
    "SELECT flow_name, flow_id, flow_definition, options, comment FROM information_schema.flows ORDER BY flow_name",
    "SELECT * FROM shop.plain ORDER BY ts",
    "SELECT * FROM shop.cpu ORDER BY host",
    "SELECT * FROM shop.logs ORDER BY ts",
    "SELECT * FROM shop.types ORDER BY k",
    "SELECT count(*), min(n), max(n), sum(n) FROM public.big",
    // What is written to disk and merged, which a function that acts would change.
    "SELECT s.region_id, s.region_rows, s.disk_size, s.memtable_size, s.sst_num, s.manifest_size FROM information_schema.region_statistics s JOIN information_schema.tables t ON s.table_id = t.table_id WHERE t.table_schema = 'shop' ORDER BY s.region_id",
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other, on a small server.
    const rows = await ask(sql);
    // The server writes the options of a table in an order that changes from one answer to the next.
    const isTables = sql.includes("create_options");
    parts.push(
      JSON.stringify(isTables ? rows.map((row) => [...row.slice(0, -1), String(row.at(-1)).split(" ").sort()]) : rows),
    );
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

console.log(`\n== GreptimeDB ${input.version}, ${runtime}`);
const handle = await open();
const guarded = await open({ readOnly: true });

await check("health and the cautions of each kind of connection", async () => {
  const health = await impl.health(handle, context());
  must(health.description === `GreptimeDB ${input.version}`, health.description);
  const cautionsOf = async (session: Loose): Promise<string[]> =>
    (await impl.testConnection.check(session, context())).cautions.map(({ id }: Loose) => id);
  equal(await cautionsOf(handle), []);
  equal(await cautionsOf(guarded), ["user-may-write"]);
  const reader = await open({ ...input.reader, readOnly: true });
  equal(await cautionsOf(reader), []);
  await impl.close(reader, context());
});
await check("a wrong password is refused", async () => {
  const { kind, message } = await refusal(open({ password: `${input.password}x` }));
  equal([kind, message], ["authentication", "The server refused the user name or the password."]);
});
await check("a write of a user who may only read is refused by the server, and said so", async () => {
  const before = await state();
  const reader = await open({ ...input.reader });
  const { kind, message } = await refusal(run(reader, "INSERT INTO shop.plain VALUES (9, 'nine', 9)"));
  equal(
    [kind, message.startsWith("The server does not allow this for the user of the connection")],
    ["permission", true],
  );
  equal((await run(reader, "SELECT count(*) FROM shop.plain")).rows, [[3]]);
  await impl.close(reader, context());
  await unchanged(before);
});

await check("every type arrives as the server holds it", async () => {
  const { columns, rows } = await run(handle, "SELECT * FROM shop.types ORDER BY k");
  const cell = (row: number, name: string) => rows[row][columns.findIndex((each: Loose) => each.name === name)];
  equal([cell(0, "i64"), cell(1, "i64")], ["-9223372036854775808", "9007199254740993"]);
  equal([cell(0, "i64s"), cell(1, "i64s")], [9007199254740991, -9007199254740991]);
  equal([cell(0, "u64"), cell(1, "u64")], ["18446744073709551615", 7]);
  equal([cell(0, "f64"), cell(1, "small")], [1.7976931348623157e308, 5e-324]);
  equal([cell(0, "dec"), cell(1, "dec")], ["1234567890123456789012345678.0123456789", "1.1000000000"]);
  equal([cell(0, "s"), cell(1, "s"), cell(2, "s")], ["", 'vär "q" \\ \u{1f600}', null]);
  equal([cell(0, "bin"), cell(1, "bin")], ["0x00ff10", "0x"]);
  equal([cell(0, "d"), cell(1, "d")], ["9999-12-31", "2024-02-29"]);
  equal([cell(0, "t0"), cell(0, "t3")], ["1969-12-31T23:59:59Z", "1969-12-31T23:59:59.999Z"]);
  equal([cell(1, "t6"), cell(1, "t9")], ["2024-02-29T12:34:56.789012Z", "2024-02-29T12:34:56.123456789Z"]);
  must(JSON.stringify(cell(0, "j")).includes("9007199254740993"), "a number in a document lost a digit");
  equal(cell(3, "f64"), null);
  equal(new Set(rows[2].slice(1, -1)).size, 1);
});

await check("a page is the rows asked for, in each form of a statement", async () => {
  const first = { limit: 2, offset: 0 };
  for (const [statement, count] of [
    ["SELECT n FROM shop.plain ORDER BY n", 2],
    ["SELECT n FROM shop.plain ORDER BY n LIMIT 1", 1],
    ["WITH a AS (SELECT n FROM shop.plain) SELECT * FROM a", 2],
    ["VALUES (1), (2), (3)", 2],
    ["SHOW TABLES FROM shop", 2],
    ["DESC TABLE shop.types", 2],
    ["TQL EVAL (0, 20, '5s') vector(1)", 2],
    ["SELECT ts, host, avg(\"usage\") RANGE '20s' FROM shop.cpu ALIGN '10s' BY (host) FILL PREV", 2],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other.
    equal([statement, (await run(handle, statement, first)).count], [statement, count]);
  }
  const page = { limit: 0, offset: 0 };
  equal((await run(handle, "SELECT n FROM shop.plain", page)).count, 0);
  // What Studio writes for a second page.
  equal((await run(handle, "SELECT n FROM shop.plain ORDER BY n LIMIT 2 OFFSET 2")).rows, [[3]]);
});

await check("a plan, and the place of an error behind a letter of two units", async () => {
  must((await run(handle, "SELECT * FROM shop.plain", undefined, { plan: true })).count > 0, "no plan");
  must((await run(handle, "TQL EVAL (0, 10, '5s') vector(1)", undefined, { plan: true })).count > 0, "no plan of TQL");
  const text = "SELECT '\u{1f600}',\n  '\u{1f600}', (2 3) FROM shop.plain";
  for (const plan of [false, true]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other.
    equal((await refusal(run(handle, text, undefined, { plan }))).position, text.indexOf("3) FROM") + 1);
  }
});

await check("a text search, and a rate inside WITH, on a read-only connection", async () => {
  equal((await run(guarded, "SELECT host FROM shop.cpu WHERE note @@ 'disk'")).rows, [["alpha"]]);
  const rate = "WITH a (t, r) AS (TQL EVAL (60, 60, '30s') rate(big{__field__=\"v\"}[30s])) SELECT round(r) FROM a";
  equal((await run(guarded, rate)).rows, [[500]]);
});

/** Makes the flow `kept`, and gives the text the server keeps of it. */
async function flowKept(statement: string): Promise<string> {
  await run(handle, statement);
  const rows = await ask("SELECT flow_definition FROM information_schema.flows WHERE flow_name = 'kept'");
  await ask("DROP FLOW kept");
  await ask("DROP TABLE IF EXISTS kept_sink");
  return String(rows[0]?.[0]);
}

await check(
  "a text that would be cut is sent with other line ends, or refused and right as the refusal says",
  async () => {
    const query = (text: string) =>
      `TQL EVAL (0, 0, '15s') sum(label_replace(vector(1), "a", "${text}", "b", "c")) * 1500`;
    const inWith = (body: string) => `WITH a (t, n) AS (${body}) SELECT n FROM a`;
    const lines = (text: string) => text.replace(") *", ")\r\n  *").replace("sum", "\r\n  sum");
    for (const [refused, ...sent] of [
      [inWith(query("\u{1f600}")), inWith(`${query("\u{1f600}")}\n`), inWith(query("\\u00e9"))],
      [`${query("\u65e5")} AS v`, `${query("\u65e5")}\nAS v`, `${query("\\u65e5")} AS v`],
      [`/* \u{1f600} */ ${query("x")}`, `/* \u{1f600} */\r\n${query("x")}`],
      [inWith(lines(query("\u{1f600}")).replace(" *", " /* \u{1f600} */ *")), inWith(lines(query("\u{1f600}")))],
    ] as [string, ...string[]][]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      equal([refused, (await refusal(run(guarded, refused))).kind], [refused, "refused-before-send"]);
      for (const text of sent) {
        // oxlint-disable-next-line no-await-in-loop -- as above.
        const { rows } = await run(guarded, text);
        equal([text, rows.map((row: unknown[]) => row.includes(1500))], [text, [true]]);
      }
    }
    // Each line end of Windows, in every place of a query.
    for (const typed of [
      inWith(`\r\n  -- it's\r\n  ${lines(query("x"))}`),
      inWith(`${lines(query("x"))}\r\n  AS n\r\n`).replace("SELECT n", "SELECT *"),
      `-- a\r\n-- b\r\n${query("x")}`,
      `-- a\r\n-- b\r\n${query("x").replace("sum", "-- minus 5\r\nsum")} AS v`,
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const { rows } = await run(guarded, typed);
      equal([typed, rows.map((row: unknown[]) => row.includes(1500))], [typed, [true]]);
    }
    const wrong = inWith(`\r\n${lines(query("x"))}\r\n`).replace("SELECT n", "SELECT\r\n  (2 3)");
    equal((await refusal(run(guarded, wrong))).position, wrong.indexOf("3)") + 1);
    const flow =
      "CREATE FLOW kept SINK TO kept_sink COMMENT '\u65e5' AS SELECT max(n) AS m, date_bin('1 minute'::INTERVAL, ts) AS w FROM big GROUP BY w HAVING max(n) < 1500";
    const text = flow.replace("AS SELECT", "\nAS SELECT").replace("AS m", "AS m, '\u65e5' AS s");
    equal((await refusal(run(handle, `${text};`))).kind, "refused-before-send");
    const whole = await flowKept(text);
    const typedLines = await flowKept(
      `${flow.replace(" SINK", "\r\nSINK").replace(" AS SELECT", "\r\nAS\r\nSELECT").replace(" HAVING", "\r\nHAVING")};`,
    );
    for (const kept of [whole, typedLines]) must(kept.trimEnd().endsWith("< 1500"), kept);
  },
);

await check("a document of more than 253 levels is its text, beside the others", async () => {
  await ask("DROP TABLE IF EXISTS deep");
  await ask("CREATE TABLE deep (n INT, j JSON, ts TIMESTAMP TIME INDEX)");
  const nested = (levels: number) => `${"[".repeat(levels)}7${"]".repeat(levels)}`;
  const levels = [1, 253, 254, 256, 257, 511, 512, 2_000];
  for (const each of levels) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other.
    await ask(`INSERT INTO deep VALUES (${each}, parse_json('${nested(each)}'), ${each})`);
  }
  const { rows, end } = await run(handle, "SELECT n, j FROM deep ORDER BY n");
  await ask("DROP TABLE deep");
  equal(
    rows.map(([n, cell]: unknown[]) => [n, typeof cell, typeof cell === "string" ? cell : JSON.stringify(cell)]),
    levels.map((each) => [each, each > 253 ? "string" : "object", nested(each)]),
  );
  equal(end.warnings.length, 1);
});

await check("a million rows are read in little memory", async () => {
  globalThis.gc?.();
  const before = process.memoryUsage().rss;
  let most = before;
  const watch = setInterval(() => (most = Math.max(most, process.memoryUsage().rss)), 20);
  const started = performance.now();
  const { count, end } = await run(handle, "SELECT * FROM public.big");
  clearInterval(watch);
  equal([count, end], [1_000_000, { rowCount: 1_000_000 }]);
  return `${Math.round(performance.now() - started)} ms, ${Math.round((most - before) / 1_048_576)} MiB more at most`;
});

await check("the tree: databases, counts, lists, columns and sources", async () => {
  const tree = async (request: object) => impl.objects.tree(handle, request, context());
  const { containers } = await tree({ action: "containers" });
  for (const name of ["shop", "my-db", "empty_db", "public", "information_schema"]) {
    must(JSON.stringify(containers).includes(`"${name}"`), `${name} is not listed`);
  }
  const { counts } = await tree({ action: "count", container: ["shop"] });
  equal([counts.view.count, counts.flow.count], [3, 1]);
  const { objects } = await tree({ action: "list", container: ["shop"], kind: "table" });
  equal(objects.length, counts.table.count);
  for (const { name } of objects) {
    // oxlint-disable-next-line no-await-in-loop -- one object after the other.
    const { detail } = await tree({ action: "describe", path: ["shop", name], kind: "table" });
    must(detail.columns.length > 0, `${name} has no columns`);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const { parts } = await impl.objects.source(handle, { path: ["shop", name], kind: "table" }, context());
    must(
      parts.every(({ text }: Loose) => typeof text === "string"),
      `${name}: ${JSON.stringify(parts)}`,
    );
  }
  const { details } = await tree({ action: "describeMany", container: ["shop"], kind: "view" });
  equal(details.length, 2);
  for (const [name, kind] of [
    ["busy", "view"],
    ["broken", "view"],
    ["cpu_avg", "flow"],
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const { parts } = await impl.objects.source(handle, { path: ["shop", name], kind }, context());
    equal(
      parts.map(({ id, text }: Loose) => [id, typeof text]),
      [
        ["definition", "string"],
        ["state", "string"],
      ],
    );
  }
});

await check("the panels", async () => {
  const panel = async (request: object) => impl.monitoring.panel(handle, request, context());
  const { overview } = await panel({ panel: "overview" });
  equal(overview.version, input.version);
  must(overview.tableCount >= 10 && overview.metrics.length >= 6, JSON.stringify(overview));
  const { tables } = await panel({ panel: "tables" });
  const big = tables.find(({ tableName }: Loose) => tableName === "big");
  equal([big?.schemaName, big?.rowCount], ["public", 1_000_000]);
});

await check(`a read-only connection runs reads, over ${input.reads.length} kinds, and changes nothing`, async () => {
  const before = await state();
  // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its statement.
  for (const kind of input.reads) await run(guarded, kind).catch((error) => must(false, `${kind}: ${error.message}`));
  await unchanged(before);
});

await check(`a read-only connection sends no write, over ${input.writes.length} kinds`, async () => {
  const before = await state();
  const alone = await open({ refuseWrites: true });
  for (const [session, plan] of [
    [guarded, false],
    [guarded, true],
    [alone, false],
  ]) {
    for (const kind of input.writes) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const error = await refusal(run(session, kind, undefined, { plan })).catch(() => undefined);
      equal([kind, error?.kind], [kind, "refused-before-send"]);
    }
  }
  await impl.close(alone, context());
  await unchanged(before);
});

await check(`a read-only connection names none of the ${input.acting.length} functions that act`, async () => {
  const before = await state();
  for (const name of input.acting) {
    for (const text of [
      `SELECT ${name}('shop.plain')`,
      `SELECT * FROM (SELECT ${name.toUpperCase()} /* a */ ( 'shop.plain' ))`,
      `EXPLAIN ANALYZE SELECT "${name}"('shop.plain')`,
      `WITH a AS (SELECT \`${name}\`('shop.plain')) SELECT 1`,
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const error = await refusal(run(guarded, text)).catch(() => undefined);
      equal([text, error?.kind], [text, "refused-before-send"]);
    }
  }
  await unchanged(before);
});

await check(`the server knows each of the ${input.reading.length} functions the package knows as reading`, async () => {
  // The words of an unknown name are short; those of a known one may be too long for the header Node.js reads.
  const isUnknown = async (name: string): Promise<boolean> =>
    asked(`SELECT "${name}"()`).then(
      ({ text }) => /Invalid function|not found/i.test(text),
      (error: Loose) => {
        if (error.cause?.code !== "UND_ERR_HEADERS_OVERFLOW") throw error;
        return false;
      },
    );
  equal(await isUnknown("no_such_function"), true);
  const unknown: string[] = [];
  for (const name of input.reading) if (await isUnknown(name)) unknown.push(name);
  return unknown.length === 0 ? undefined : `not as a function of a row: ${unknown.join(", ")}`;
});

/** The statements that are stopped, each with what is made for it before. */
const READ_STOPPED: Readonly<Record<string, string>> = {
  "a read that computes":
    "SELECT count(*) FROM public.big a JOIN public.big b ON a.n % 500 = b.n % 500 WHERE a.v + b.v > 3",
  "a read that streams": "SELECT * FROM public.big",
};
const STOPPED_TABLE = "CREATE TABLE stopped (n BIGINT, ts TIMESTAMP TIME INDEX)";
const FILL = "INSERT INTO stopped SELECT value, value::TIMESTAMP(3) FROM generate_series(1, 1000000)";
const WRITE_STOPPED: Readonly<Record<string, readonly [statement: string, before: readonly string[]]>> = {
  "an INSERT": [FILL, [STOPPED_TABLE]],
  "a DELETE": ["DELETE FROM stopped WHERE n % 2 = 0", [STOPPED_TABLE, FILL]],
  "a CREATE TABLE": [STOPPED_TABLE, []],
};
const ORDERS = ["cancel alone", "abort, then cancel", "cancel, then abort", "abort alone"] as const;
const WAITS = [0, 10, 30, 60, 150, 400, 1_500];

/** The time of the CPU the server has used, in milliseconds. */
async function cpu(): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${input.port}/metrics`, { headers: { authorization } });
  const used = /^greptime_cgroups_cpu_usage_microseconds (\d+)/m.exec(await response.text())?.[1];
  if (used === undefined) throw new Error("the server does not say how much of the CPU it has used");
  return Number(used) / 1_000;
}

/** How long the server went on after a stop, in milliseconds: until it used less than a quarter of its CPU. */
async function untilQuiet(): Promise<number> {
  const started = performance.now();
  /* oxlint-disable no-await-in-loop -- one look after the other. */
  for (;;) {
    const [used, at] = [await cpu(), performance.now()];
    await pause(200);
    if ((await cpu()) - used < (performance.now() - at) / 4) return at - started;
    must(at - started < 6_000, "the statement still runs on the server");
  }
  /* oxlint-enable no-await-in-loop */
}

/** What is stored in the table a stopped statement writes. */
async function stored(): Promise<number | undefined> {
  const { status, text } = await asked("SELECT count(*) FROM stopped");
  if (status !== 200) {
    must(/not found/i.test(text), text.slice(0, 200));
    return undefined;
  }
  return (JSON.parse(text) as Loose).output[0].records.rows[0][0];
}

interface Stopped {
  /** The failure the run was told, or undefined where it ended by itself. */
  readonly error: Loose;
  readonly cancelled: boolean | undefined;
}

async function stopOnce(
  session: Loose,
  statement: string,
  order: (typeof ORDERS)[number],
  wait: number,
): Promise<Stopped> {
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
  must(took < 2_000, `it took ${Math.round(took)} ms`);
  if (error === undefined) must(cancelled !== true, "the statement answered, and the cancel said that it ended it");
  return { error, cancelled };
}

/** Each order at each time, `stops` times in all for an order, and what they came to. */
async function eachStop(work: (order: (typeof ORDERS)[number], wait: number) => Promise<string>): Promise<string> {
  const outcomes: Record<string, number> = {};
  let turn = 0;
  for (const order of ORDERS) {
    for (let each = 0; each < input.stops; each += 1) {
      const wait = WAITS[turn % WAITS.length] as number;
      turn += 1;
      // oxlint-disable-next-line no-await-in-loop -- one after the other, on a server of one CPU.
      const outcome = await work(order, wait).catch((error: Error) => {
        throw new Error(`${order}, ${wait} ms after the start: ${error.message}`);
      });
      outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
    }
  }
  return Object.entries(outcomes)
    .map(([outcome, count]) => `${count} ${outcome}`)
    .join(", ");
}

const far = await distant(20);
const distantSession = await open({ port: far.port });
for (const [name, statement] of Object.entries(READ_STOPPED)) {
  // oxlint-disable-next-line no-await-in-loop -- one kind after the other, on a server of one CPU.
  await check(`${name}, stopped with 20 ms each way`, async () => {
    let longest = 0;
    const outcomes = await eachStop(async (order, wait) => {
      const { error, cancelled } = await stopOnce(distantSession, statement, order, wait);
      if (error === undefined) return "finished";
      // Only a read that was not sent, or whose rows were coming, is known to have ended.
      const isEnd = !error.message.includes("may go on");
      equal([error.kind, cancelled ?? isEnd], ["cancelled", isEnd]);
      longest = Math.max(longest, await untilQuiet());
      return "ended";
    });
    return `${outcomes}, the server was quiet after ${Math.round(longest)} ms at most`;
  });
}
for (const [name, [statement, before]] of Object.entries(WRITE_STOPPED)) {
  // oxlint-disable-next-line no-await-in-loop -- as above.
  await check(`${name}, stopped with 20 ms each way`, async () => {
    const kept: (number | string)[] = [];
    const outcomes = await eachStop(async (order, wait) => {
      await ask("DROP TABLE IF EXISTS stopped");
      for (const each of before) await ask(each);
      const was = await stored();
      const { error, cancelled } = await stopOnce(distantSession, statement, order, wait);
      if (error === undefined) return "finished";
      await untilQuiet();
      const left = await stored();
      if (error.message.includes("Nothing was run")) {
        equal([error.kind, cancelled ?? true, left], ["cancelled", true, was]);
        return "not sent";
      }
      equal([error.kind, cancelled ?? false], ["connection", false]);
      must(error.message.startsWith("The connection to the server was closed."), error.message);
      await pause(1_000);
      equal(await stored(), left);
      kept.push(left ?? "no table");
      return "closed";
    });
    return `${outcomes}${kept.length === 0 ? "" : `, which left ${[...new Set(kept)].join(", ")}`}`;
  });
}

await check("a write out of time is told inside its call, and no row is added after it", async () => {
  await ask("DROP TABLE IF EXISTS stopped");
  await ask(STOPPED_TABLE);
  const statement =
    "INSERT INTO stopped SELECT a.n * 1000 + b.n, (a.n * 1000 + b.n)::TIMESTAMP(3) FROM public.big a CROSS JOIN public.big b WHERE b.n <= 20";
  const error = await refusal(run(distantSession, statement, undefined, { ctx: context(undefined, 3_000) }));
  equal([error.kind, error.message.startsWith("The connection to the server was closed.")], ["timeout", true]);
  await untilQuiet();
  const left = await stored();
  await pause(1_000);
  equal(await stored(), left);
  return `${left} rows were left`;
});
await ask("DROP TABLE IF EXISTS stopped");
await impl.close(distantSession, context());
far.close();

await impl.close(handle, context());
await impl.close(guarded, context());
await check("no password is in an answer or a refusal", async () => {
  const all = seen.join("\n");
  for (const { user, password } of [input, input.reader]) {
    must(!all.includes(password), "the password is there");
    must(!all.includes(btoa(`${user}:${password}`)), "its Basic form is there");
  }
});

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
