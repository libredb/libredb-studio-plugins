/**
 * The live check's own checks: the package's built bundle against a real server, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (timeplus-live.ts writes it) with the bundle's path and the server. It prints one line
 * for each check, never a password, and exits with 1 when one failed. What a stopped statement came to is read from
 * the server itself, never from what the package says.
 */
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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
  readonly streamingPort: number;
  readonly nativePort: number;
  readonly user: string;
  readonly password: string;
  readonly bare: SignIn;
  readonly reader: SignIn;
  /** How often each kind of statement is stopped in each order. */
  readonly stops: number;
  readonly everyday: readonly string[];
  readonly manyRows: number;
  /** Of a server that speaks TLS, on which nothing else is checked: its authority, and another one. */
  readonly tls?: { readonly ca: string; readonly otherCa: string };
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
const context = (ms = 120_000, signal: AbortSignal = AbortSignal.timeout(ms)) => ({
  deadline: Date.now() + ms,
  signal,
  env: { get: () => undefined },
  socketEgress,
});

async function open({
  port = input.port,
  refuseWrites = false,
  more = {} as object,
  as = { user: input.user, password: input.password } as object,
  tls = undefined as object | undefined,
} = {}): Promise<Loose> {
  const { handle } = await impl.open({
    ...context(),
    engine: "timeplus",
    connectionId: "live",
    connection: { host: "127.0.0.1", port, ...as, ...more },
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
  { runId = undefined as string | undefined, ctx = context() } = {},
): Promise<Loose> {
  const answer = await impl.console.execute(handle, { statement, page, runId }, ctx);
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
  return {
    columns: result.columns.map((column: Loose) => column.name),
    rows,
    count,
    end,
    warnings: answer.warnings.map((warning: Loose) => warning.message),
  };
}

/** One statement of the check itself, to look at what the package left behind, with the server's own forms of a value. */
async function ask(sql: string, params: Readonly<Record<string, string>> = {}, port = input.port): Promise<Loose> {
  const query = new URLSearchParams({ default_format: "JSONCompact", ...params }).toString();
  const response = await fetch(`http://127.0.0.1:${port}/?${query}`, {
    method: "POST",
    body: sql,
    headers: { authorization: `Basic ${btoa(`${input.user}:${input.password}`)}` },
  });
  const text = await response.text();
  if (response.status !== 200) throw new Error(text);
  const answer = text === "" ? {} : (JSON.parse(text) as Loose);
  if (answer.exception !== undefined) throw new Error(answer.exception);
  return answer;
}

/** The statements that run on the server but for those of the materialized views. */
async function running(): Promise<string[]> {
  const { data } = await ask(
    "SELECT query FROM system.processes WHERE query_id NOT LIKE '.mv-%' AND query NOT LIKE '%FROM system.processes%'",
  );
  return data.map(([query]: [string]) => query);
}

/** Waits until nothing runs, for at most a second: a statement leaves the list a moment after its end. */
async function mustBeIdle(): Promise<void> {
  let left: string[] = [];
  for (let each = 0; each < 20; each += 1) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after something still ran.
    left = await running();
    if (left.length === 0) return;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await pause(50);
  }
  throw new Error(`still runs: ${left.join(" | ")}`);
}

const LIVE = "SETTINGS query_mode='streaming'";
const WRITES = [
  "INSERT INTO per_site (site, c) VALUES ('read-only', 1)",
  "CREATE STREAM made (a int32)",
  "CREATE OR REPLACE VIEW v_hot AS SELECT 1 AS a",
  "ALTER STREAM per_site ADD COLUMN z int32",
  "DELETE FROM per_site WHERE 1",
  "TRUNCATE STREAM clog",
  "RENAME STREAM clog TO clog2",
  "OPTIMIZE STREAM devices",
  "DROP STREAM clog",
  "DROP FUNCTION plus_one",
  "CREATE USER made",
  "GRANT SELECT ON *.* TO studio_bare",
  "SYSTEM FLUSH LOGS",
  "KILL QUERY WHERE 1",
  "SET max_threads = 1",
  "USE shop",
];

/** One name, with a backslash in it. */
const ESCAPED = [String.raw`"ur\x6c"`, String.raw`"u\rl"`, "`\\x75rl`"];

const PORTS = [input.port, input.streamingPort] as const;
const nameOf = (port: number): string => (port === input.port ? "8123" : "3218");
const READ = 'SELECT device FROM "default"."devices" ORDER BY device';

if (input.tls !== undefined) {
  const { ca, otherCa } = input.tls;
  // The other port speaks none on any version tried.
  const port = input.streamingPort;
  await check("TLS on 3218: read under its own authority, refused under another and without TLS", async () => {
    const handle = await open({ port, tls: { mode: "verify-full", caCert: ca } });
    equal((await run(handle, "SELECT number FROM numbers(3)")).rows, [[0], [1], [2]]);
    await impl.close(handle, context());
    const other = await refusal(open({ port, tls: { mode: "verify-full", caCert: otherCa } }));
    must(other.message.includes("under SSL / TLS"), other.message);
    await refusal(open({ port, more: { allowInsecureAuth: true } }));
  });
} else {
  await checkAll();
}

const leaks = [
  input.password,
  input.bare?.password,
  input.reader?.password,
  "seed-secret-1",
  "seed-secret-2",
  "seed-secret-3",
];
await check("no password in anything the package said", async () => {
  for (const secret of leaks) must(!seen.some((text) => text.includes(secret)), "a password was shown");
});
console.log(
  `${failed === 0 ? "PASSED" : "FAILED"} on Proton ${input.version} under ${runtime}: ${passed} of ${passed + failed}`,
);
process.exit(failed === 0 ? 0 : 1);

/** A cell as both sides can write it: a number by its value, and what is none as null. */
function same(cell: Loose): unknown {
  if (Array.isArray(cell)) return cell.map(same);
  if (typeof cell === "number" || typeof cell === "boolean") return String(Number(cell));
  if (typeof cell !== "string") return cell;
  if (/^-?(?:nan|inf)$/.test(cell)) return null;
  return /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/.test(cell) ? String(Number(cell)) : cell;
}

/** The name the server gives a subquery holds a number that grows with each. */
function unnumbered(name: string): string {
  return name.replace(/^_subquery\d+$/, "_subquery");
}

/** The package's answer beside the server's own to the same text: the names, the rows, their order, and every page. */
async function compare(handle: Loose, port: number, statement: string): Promise<"answered" | "refused"> {
  let own: Loose;
  try {
    own = await ask(statement, { query_mode: "snapshot" }, port);
  } catch {
    await refusal(run(handle, statement));
    return "refused";
  }
  const whole = await run(handle, statement);
  const names: string[] = own.meta.map((column: Loose) => column.name);
  equal(
    whole.columns.map(unnumbered),
    names.map((name, place) => unnumbered(names.indexOf(name) < place ? `${name} (2)` : name)),
  );
  equal(whole.rows.map(same), own.data.map(same));
  const paged: unknown[][] = [];
  for (let offset = 0; offset <= whole.count; offset += 3) {
    const { rows } = await run(handle, statement, { limit: 3, offset });
    paged.push(...rows);
  }
  equal(paged, whole.rows);
  return "answered";
}

async function checkAll(): Promise<void> {
  const handle = await open();
  const streaming = await open({ port: input.streamingPort });

  await check("open: version, health and a test without a caution", async () => {
    const health = await impl.health(handle, context());
    equal(health.description, `Timeplus Proton ${input.version}`);
    equal(await impl.testConnection.check(handle, context()), { cautions: [] });
  });
  await check("open: refused for a wrong password, a missing database, and the native port", async () => {
    equal((await refusal(open({ as: { user: input.user, password: "wrong-one" } }))).kind, "authentication");
    equal((await refusal(open({ more: { database: "nowhere" } }))).message, "There is no database nowhere.");
    must((await refusal(open({ port: input.nativePort }))).kind === "connection", "the native port");
  });
  await check("open: a user that may change nothing, on each port", async () => {
    const bare = await open({ as: input.bare });
    equal((await run(bare, READ, { limit: 2, offset: 0 })).count, 2);
    equal((await run(bare, READ, { limit: 2, offset: 2 })).rows, (await run(bare, READ)).rows.slice(2, 4));
    equal((await run(bare, "SELECT number FROM system.numbers", { limit: 2, offset: 7 })).end, {});
    await mustBeIdle();
    const { cautions } = await impl.testConnection.check(bare, context());
    equal(
      cautions.map((caution: Loose) => caution.id),
      ["settings-refused"],
    );
    await impl.close(bare, context());
    must(
      (await refusal(open({ as: input.bare, port: input.streamingPort }))).message.includes("Use port 8123"),
      "3218",
    );
  });

  await check("values: exact", async () => {
    const { rows } = await run(
      handle,
      "SELECT to_int64('-9223372036854775808'), to_int64(7), to_uint256('115792089237316195423570985008687907853269984665640564039457584007913129639935'), to_decimal64('1.10', 4), nan, -inf, to_float32(0.1), true, null, [to_int64(9007199254740993)], map_cast('a', 1, 'a', 2), to_datetime64('2024-01-05 10:11:12.345', 3, 'UTC'), unhex('00')",
    );
    equal(rows[0]?.slice(0, 10), [
      ...["-9223372036854775808", 7, "115792089237316195423570985008687907853269984665640564039457584007913129639935"],
      ...["1.1000", "nan", "-inf", 0.1, true, null, ["9007199254740993"]],
    ]);
    equal(rows[0]?.[10], '{"a":1,"a":2}');
    equal(rows[0]?.[11], "2024-01-05 10:11:12.345");
  });

  for (const [at, session] of [handle, streaming].entries()) {
    await check(
      `everyday: ${input.everyday.length} statements and their pages on ${nameOf(PORTS[at] as number)}`,
      async () => {
        const counts = { answered: 0, refused: 0 };
        const wrong: string[] = [];
        for (const statement of input.everyday) {
          try {
            counts[await compare(session, PORTS[at] as number, statement)] += 1;
          } catch (error) {
            wrong.push(`${statement}: ${(error as Error).message}`);
          }
        }
        if (wrong.length > 0) throw new Error(`${wrong.length} differ\n${wrong.join("\n")}`);
        return `${counts.answered} the same, ${counts.refused} refused by the server`;
      },
    );
  }

  await check("pages: a window over all rows has its whole value on each page", async () => {
    const statement = "SELECT number, sum(number) OVER () AS all, neighbor(number, 1) AS next FROM numbers(10)";
    for (const [offset, first] of [
      [0, 1],
      [3, 4],
    ] as const) {
      const { rows } = await run(handle, statement, { limit: 3, offset });
      equal(
        rows.map((row: unknown[]) => row[1]),
        [45, 45, 45],
      );
      equal(rows[0]?.[2], first);
    }
  });

  await checkForms(handle, streaming);
  await checkTree(handle);
  await checkLive();
  await checkSlow(handle);
  await checkStops();
  await checkReadOnly();

  await check("panels", async () => {
    for (const panel of ["overview", "tables", "storage"]) await impl.monitoring.panel(handle, { panel }, context());
    const long = run(handle, "SELECT sleep_each_row(1) FROM numbers(3) SETTINGS max_block_size=1");
    await pause(800);
    const { activeSessions } = await impl.monitoring.panel(handle, { panel: "activeSessions", limit: 50 }, context());
    seen.push(JSON.stringify(activeSessions));
    must(
      activeSessions.some((each: Loose) => each.query.startsWith("SELECT sleep_each_row")),
      "the read is not listed",
    );
    must(
      activeSessions.some((each: Loose) => each.user === "materialized view"),
      "no materialized view is listed",
    );
    await long;
    await ask("SYSTEM FLUSH LOGS");
    const { slowQueries } = await impl.monitoring.panel(handle, { panel: "slowQueries", limit: 50 }, context());
    seen.push(JSON.stringify(slowQueries));
    must(slowQueries.length > 0, "no slow query");
    const { tables } = await impl.monitoring.panel(handle, { panel: "tables", schema: "default" }, context());
    const rowsIn = (name: string) => tables.find((each: Loose) => each.tableName === name)?.rowCount;
    equal([rowsIn("big"), rowsIn("emp")], [input.manyRows, 8]);
  });
  await impl.close(handle, context());
  await impl.close(streaming, context());
}

/** Reads made of several, or of one inside of another, whose pages are parts of the whole answer. */
async function checkForms(handle: Loose, streaming: Loose): Promise<void> {
  const one = "SELECT number FROM numbers(30)";
  const forms = [
    `${one} EXCEPT SELECT number FROM numbers(17)`,
    `${one} INTERSECT SELECT number FROM numbers(13)`,
    `${one} UNION ALL SELECT number FROM numbers(7)`,
    `SELECT number FROM view(${one})`,
    `SELECT count(), max(number) FROM view(${one})`,
    `SELECT number FROM (${one} EXCEPT SELECT number FROM numbers(17))`,
    `WITH c AS (${one} INTERSECT SELECT number FROM numbers(13)) SELECT number FROM c`,
    `${one} WHERE number NOT IN (SELECT number FROM view(SELECT number FROM numbers(17)))`,
    "SELECT id FROM emp EXCEPT SELECT id FROM emp WHERE id < 4",
    "SELECT number, neighbor(number, 1) AS next FROM numbers(30)",
    "SELECT number FROM numbers(30) LIMIT 9 OFFSET 2",
  ];
  const sorted = (rows: unknown[][]): string[] => rows.map((row) => JSON.stringify(row)).sort();
  await check(`pages: ${forms.length} forms of a read, page by page on both ports`, async () => {
    for (const [at, session] of [handle, streaming].entries()) {
      for (const statement of forms) {
        const { data } = await ask(statement, { query_mode: "snapshot" }, PORTS[at] as number);
        const found: unknown[][] = [];
        for (let offset = 0; offset <= data.length; offset += 4) {
          const { rows } = await run(session, statement, { limit: 4, offset });
          equal([statement, offset, rows.length], [statement, offset, Math.min(4, data.length - offset)]);
          found.push(...rows);
        }
        equal([statement, sorted(found)], [statement, sorted(data)]);
      }
    }
  });
}

async function checkTree(handle: Loose): Promise<void> {
  const tree = (request: object): Promise<Loose> => impl.objects.tree(handle, request, context());
  await check("tree: databases, counts, lists, columns and sources", async () => {
    const { containers } = await tree({ action: "containers" });
    equal(
      containers.map((each: Loose) => each.name),
      ["default", "neutron", "shop"].filter((name) => containers.some((each: Loose) => each.name === name)),
    );
    const { counts } = await tree({ action: "count", container: ["default"] });
    for (const [kind, { count }] of Object.entries<Loose>(counts)) {
      const { objects } = await tree({ action: "list", container: ["default"], kind });
      equal(objects.length, count);
      if (kind !== "function") {
        const { details } = await tree({ action: "describeMany", container: ["default"], kind });
        equal(details.length, count);
        must(
          details.every((each: Loose) => each.columns.length > 0),
          "an object without a column",
        );
      }
      for (const { path, name } of objects) {
        const { parts } = await impl.objects.source(handle, { path, kind }, context());
        seen.push(JSON.stringify(parts));
        must(parts[0].text?.startsWith("CREATE ") === true, `${name} has no source: ${parts[0].unavailable}`);
        if (/^(?:d_web|ext_far)$/.test(name)) equal(parts[0].form, "partial");
      }
    }
    seen.push(JSON.stringify(await run(handle, "SHOW STREAMS")));
  });
}

/** One read that may wait for new rows: how long it took, and what it came to. */
async function timed(
  port: number,
  statement: string,
  page: object = { limit: 500, offset: 0 },
  ms = 60_000,
): Promise<Loose> {
  const session = await open({ port });
  const began = performance.now();
  try {
    const answer = await run(session, statement, page, { ctx: context(ms) }).catch((error: Loose) => ({
      refused: (error.cause ?? error).message as string,
      kind: (error.cause ?? error).kind as string,
    }));
    return { ...answer, ms: Math.round(performance.now() - began) };
  } finally {
    await impl.close(session, context());
  }
}

/** Runs `work` for each of `items`, a few at a time. */
async function each<Item>(items: readonly Item[], work: (item: Item) => Promise<void>): Promise<void> {
  const left = [...items];
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (let item = left.shift(); item !== undefined; item = left.shift()) await work(item);
    }),
  );
}

async function checkLive(): Promise<void> {
  const ENDS = "ends";
  const WAITS = "waits";
  const { data } = await ask(
    "SELECT database, name FROM system.tables WHERE database IN ('default', 'shop') AND name != 'big'",
  );
  const clicks: string[] = data.map(([database, name]: [string, string]) => {
    const quoted = [database, name].map((each) => `"${each.replaceAll(/["\\]/g, "\\$&")}"`);
    return `SELECT * FROM ${quoted.join(".")}`;
  });
  const cases: readonly (readonly [string, string])[] = [
    ["SELECT device FROM devices", ENDS],
    [`SELECT device FROM devices ${LIVE}`, WAITS],
    ["SELECT device FROM v_live", WAITS],
    ["SELECT device FROM v_two", WAITS],
    ["SELECT count() FROM v_three", WAITS],
    ["SELECT * FROM v_window", ENDS],
    [`SELECT window_start, count() FROM tumble(devices, 1s) GROUP BY window_start ${LIVE}`, WAITS],
    ["SELECT device FROM (SELECT device FROM v_live)", WAITS],
    ["SELECT device FROM v_live UNION ALL SELECT device FROM devices", WAITS],
    ["SELECT id FROM v_rnd", WAITS],
    ["SELECT raw FROM v_ext WHERE raw LIKE '%nothing like it%'", WAITS],
    ["SELECT device FROM v_far", WAITS],
    ["WITH x AS (SELECT device FROM v_live) SELECT count() FROM x", WAITS],
  ];
  for (const isWritten of [false, true]) {
    await check(
      `live: a click on each of ${clicks.length} objects and ${cases.length} reads on both ports, ${isWritten ? "while rows come" : "without a new row"}`,
      async () => {
        const writer = isWritten
          ? setInterval(
              () => void ask("INSERT INTO devices (device, temperature) VALUES ('f', 1)").catch(() => undefined),
              700,
            )
          : undefined;
        const wrong: string[] = [];
        let longest = 0;
        const items = PORTS.flatMap((port) => [
          ...clicks.map((statement) => [port, statement, undefined] as const),
          ...cases.map(([statement, how]) => [port, statement, how] as const),
        ]);
        try {
          await each(items, async ([port, statement, how]) => {
            const answer = await timed(port, statement);
            longest = Math.max(longest, answer.ms);
            const waited =
              answer.warnings?.some((text: string) => text.startsWith("This read waits for new rows")) === true;
            const far = statement.includes("d_web");
            const fits = far || (answer.refused === undefined && (how === undefined || waited === (how === WAITS)));
            if (answer.ms > 11_000 || !fits)
              wrong.push(`${nameOf(port)} ${statement}: ${JSON.stringify(answer).slice(0, 400)}`);
          });
        } finally {
          clearInterval(writer);
        }
        if (wrong.length > 0) throw new Error(wrong.join("\n"));
        await mustBeIdle();
        return `the longest took ${longest} ms`;
      },
    );
  }
  await check("live: the only row that comes is shown", async () => {
    const answer = timed(input.port, "SELECT device FROM v_two WHERE device = 'alone'");
    await pause(2_000);
    await ask("INSERT INTO devices (device, temperature) VALUES ('alone', 1)");
    const { count, warnings } = await answer;
    must(count === 1 && warnings[0].includes("This is the 1 row of the first 10 seconds."), JSON.stringify(warnings));
    await mustBeIdle();
  });
  await check("live: rows that come are shown, and a full page ends the read at once", async () => {
    const writer = setInterval(
      () => void ask("INSERT INTO devices (device, temperature) VALUES ('g', 1)").catch(() => undefined),
      300,
    );
    try {
      const some = await timed(input.port, "SELECT device FROM v_two");
      must(
        some.count > 5 && some.warnings[0].includes(`These are the ${some.count} rows of the first 10 seconds.`),
        JSON.stringify(some),
      );
      const full = await timed(input.port, `SELECT device FROM devices ${LIVE}`, { limit: 3, offset: 0 });
      must(
        full.count === 3 && full.ms < 5_000 && full.warnings[0].includes("It stopped at 3 rows"),
        JSON.stringify(full),
      );
    } finally {
      clearInterval(writer);
    }
    await mustBeIdle();
  });
  await check("live: a view that is made one that waits, while a read of it runs", async () => {
    const reads = [0, 5, 20, 100, 200].map(async (ms) => {
      await pause(ms);
      return timed(input.port, "SELECT device FROM v_swap", { limit: 500, offset: 0 }, 20_000);
    });
    await pause(10);
    await ask(`CREATE OR REPLACE VIEW v_swap AS SELECT device FROM devices ${LIVE}`);
    const answers = await Promise.all(reads);
    await ask("CREATE OR REPLACE VIEW v_swap AS SELECT device FROM devices");
    must(
      answers.every((answer) => answer.ms < 21_000),
      JSON.stringify(answers),
    );
    await mustBeIdle();
    return answers.map((answer) => `${answer.ms} ms`).join(", ");
  });
  await check(
    "live: a stored side joined with one that waits, and a subquery that waits, end with a sentence",
    async () => {
      for (const statement of [
        "SELECT a.device FROM table(devices) AS a JOIN v_live AS b ON a.device = b.device",
        "SELECT (SELECT count() FROM v_live)",
      ]) {
        const answer = await timed(input.port, statement, { limit: 500, offset: 0 }, 13_000);
        must(answer.ms < 13_500 && (answer.refused ?? answer.warnings[0] ?? "").length > 0, JSON.stringify(answer));
      }
      await mustBeIdle();
    },
  );
}

async function checkSlow(handle: Loose): Promise<void> {
  await check("slow: a stored read of 15 seconds answers every row", async () => {
    const began = performance.now();
    const { count, warnings } = await run(
      handle,
      "SELECT number, sleep_each_row(1) FROM numbers(15) SETTINGS max_block_size=1",
      { limit: 500, offset: 0 },
    );
    equal([count, warnings], [15, []]);
    return `${Math.round(performance.now() - began)} ms`;
  });
  await check(`large: ${input.manyRows.toLocaleString("en-US")} rows`, async () => {
    const before = process.memoryUsage().rss;
    let most = before;
    const watch = setInterval(() => (most = Math.max(most, process.memoryUsage().rss)), 50);
    const began = performance.now();
    const { count, warnings } = await run(handle, "SELECT n, s FROM big");
    clearInterval(watch);
    equal([count, warnings], [input.manyRows, []]);
    return `${Math.round(performance.now() - began)} ms, ${Math.round((most - before) / 1_048_576)} MiB more memory at most`;
  });
}

async function checkStops(): Promise<void> {
  const kinds: Readonly<Record<string, string>> = {
    computing: "SELECT sum(cos(number)) FROM numbers(100000000000)",
    "rows without end": "SELECT number FROM system.numbers",
    "waiting for rows": `SELECT device FROM devices ${LIVE}`,
    "a live count": `SELECT count() FROM devices ${LIVE}`,
    sleeping: "SELECT sleep_each_row(1) FROM numbers(60) SETTINGS max_block_size=1",
  };
  const orders = ["cancel", "abort", "cancel, abort", "abort, cancel"] as const;
  await check(
    `stops: ${Object.keys(kinds).length} kinds in ${orders.length} orders, ${input.stops} times each, at once and after a while`,
    async () => {
      const wrong: string[] = [];
      let longest = 0;
      const items = Object.entries(kinds).flatMap(([kind, statement]) =>
        orders.flatMap((order) =>
          Array.from({ length: input.stops }, (_, time) => ({
            kind,
            statement,
            order,
            wait: [0, 1, 5, 400, 900][time % 5] as number,
          })),
        ),
      );
      await each(items, async ({ kind, statement, order, wait }) => {
        const session = await open();
        const [abort, runId] = [new AbortController(), "one"];
        const ended = run(session, statement, { unlimited: true }, { runId, ctx: context(60_000, abort.signal) }).then(
          () => "answered",
          (error: Loose) => (error.cause ?? error).message as string,
        );
        await pause(wait);
        const began = performance.now();
        const cancel = (): Promise<Loose> => impl.console.cancel(session, { runId }, context(5_000));
        for (const step of order.split(", ")) {
          if (step === "abort") abort.abort();
          else void cancel();
          await pause(20);
        }
        const how = await ended;
        longest = Math.max(longest, performance.now() - began);
        if (!/^The statement was cancelled(?:\.| before)/.test(how))
          wrong.push(`${kind}, ${order}, ${wait} ms: ${how}`);
        await impl.close(session, context());
      });
      if (wrong.length > 0) throw new Error(wrong.join("\n"));
      await mustBeIdle();
      return `${items.length} stops, the longest took ${Math.round(longest)} ms`;
    },
  );
  await check("stops: a view that is made and one that is dropped, and what the server holds afterwards", async () => {
    const told = { "said nothing false": 0, "carried out all the same": 0 };
    const items = Array.from({ length: input.stops * 8 }, (_, at) => ({ at, wait: at % 4, drops: at % 2 === 1 }));
    await each(items, async ({ at, wait, drops }) => {
      const name = `stopped_${at}`;
      if (drops) await ask(`CREATE VIEW ${name} AS SELECT 1 AS a`);
      const session = await open();
      const statement = drops ? `DROP VIEW ${name}` : `CREATE VIEW ${name} AS SELECT 1 AS a`;
      const ended = run(session, statement, { unlimited: true }, { runId: "one" }).then(
        () => "answered",
        (error: Loose) => (error.cause ?? error).message as string,
      );
      await pause(wait);
      const { cancelled } = await impl.console.cancel(session, { runId: "one" }, context(5_000));
      const how = await ended;
      const { data } = await ask(`SELECT count() FROM system.tables WHERE name = '${name}'`);
      const isDone = (Number(data[0][0]) === 1) !== drops;
      if (isDone && how !== "answered") told["carried out all the same"] += 1;
      const saysNothingRan = cancelled === true || /cancelled/.test(how);
      must(!(isDone && saysNothingRan), `${statement} was carried out: ${how}, ${cancelled}`);
      must(isDone || how !== "answered", `${statement} was not carried out: ${how}`);
      told["said nothing false"] += 1;
      if (Number(data[0][0]) === 1) await ask(`DROP VIEW ${name}`);
      await impl.close(session, context());
    });
    return JSON.stringify(told);
  });
  await check("stops: a result closed after its first rows, and a session closed under a run", async () => {
    const session = await open();
    const answer = await impl.console.execute(
      session,
      { statement: "SELECT number FROM system.numbers", page: { unlimited: true } },
      context(),
    );
    await answer.results[0].next(LIMIT);
    await answer.results[0].close();
    await mustBeIdle();
    const running = run(session, "SELECT sum(cos(number)) FROM numbers(100000000000)").catch(() => undefined);
    await pause(500);
    await impl.close(session, context());
    await running;
    await mustBeIdle();
  });
}

async function checkReadOnly(): Promise<void> {
  await ask("CREATE VIEW v_below AS SELECT number FROM numbers(10) WHERE number < {top:uint64}");
  await check("read-only: no form of a name reaches another server", async () => {
    let asked = 0;
    const listener = createServer((_request, response) => {
      asked += 1;
      response.end("1\n");
    });
    await new Promise<void>((ready) => listener.listen(0, "127.0.0.1", ready));
    const place = `('http://127.0.0.1:${(listener.address() as AddressInfo).port}/', 'CSV', 'a int8')`;
    try {
      for (const as of [{ user: input.user, password: input.password }, input.reader, input.bare]) {
        const session = await open({ refuseWrites: true, as });
        for (const name of ["url", "URL", '"url"', "`url` ", "url /* a */ ", ...ESCAPED]) {
          for (const statement of [
            `SELECT * FROM ${name}${place}`,
            `SELECT * FROM numbers(1) AS limit, ${name}${place}`,
            `DESCRIBE ${name}${place}`,
          ]) {
            equal([statement, (await refusal(run(session, statement))).kind], [statement, "refused-before-send"]);
          }
        }
        await impl.close(session, context());
      }
      equal(asked, 0);
    } finally {
      listener.close();
    }
  });
  const state = async (): Promise<string> => {
    const asked = await Promise.all(
      [
        "SELECT database, name, engine, create_table_query FROM system.tables WHERE database != 'system' ORDER BY 1, 2",
        "SELECT name FROM system.functions WHERE origin != 'System' ORDER BY 1",
        "SELECT name FROM system.users ORDER BY 1",
        "SELECT count() FROM table(per_site) WHERE site = 'read-only'",
      ].map((statement) => ask(statement)),
    );
    return JSON.stringify(asked.map(({ data }) => data));
  };
  for (const [name, as] of [
    ["all", { user: input.user, password: input.password }],
    ["to read", input.reader],
  ] as const) {
    await check(
      `read-only: a user with the right ${name === "all" ? "to write" : name} runs reads and no write`,
      async () => {
        const before = await state();
        const session = await open({ refuseWrites: true, as });
        for (const statement of [
          READ,
          "SHOW STREAMS",
          "DESCRIBE devices",
          "EXISTS STREAM devices",
          `EXPLAIN ${READ}`,
          `WITH 1 AS x ${READ}`,
        ]) {
          must((await run(session, statement)).count > 0, statement);
        }
        equal((await run(session, "SELECT number FROM numbers(9)", { limit: 2, offset: 2 })).rows, [[2], [3]]);
        for (const [statement, count] of [
          ["SELECT device FROM table(devices)", 3],
          ["SELECT window_start, count() AS c FROM tumble(devices, 1s) GROUP BY window_start", 1],
          ["SELECT device FROM dedup(devices, device)", 3],
          ["SELECT device FROM changelog(devices, device)", 3],
          ["WITH c AS (SELECT device FROM table(devices)) SELECT device FROM c", 3],
          ["SELECT number FROM v_below(top = 2)", 2],
          ["DESCRIBE table(devices)", 5],
          ["SELECT device FROM table(devices) SETTINGS max_threads = 1, join_use_nulls = true, log_comment = 'a'", 3],
        ] as const) {
          must((await run(session, statement)).count >= count, statement);
        }
        for (const statement of [
          "SELECT device FROM table(devices) SETTINGS readonly = 0",
          "SELECT device FROM (SELECT device FROM table(devices) SETTINGS readonly = 1, readonly = 0)",
        ]) {
          equal([statement, (await refusal(run(session, statement))).kind], [statement, "permission"]);
        }
        // The settings of a read of new rows. A user who may write needs a function that the package knows beside them.
        for (const from of name === "all" ? ["dedup(devices, device)"] : ["dedup(devices, device)", "devices"]) {
          for (const more of ["", ", seek_to = '-1h'", ", replay_speed = 1000, replay_time_column = 'at'"]) {
            const statement = `SELECT device FROM ${from} SETTINGS query_mode = 'streaming', seek_to = 'earliest'${more}`;
            equal([statement, (await run(session, statement, { limit: 2, offset: 0 })).count], [statement, 2]);
          }
        }
        for (const given of ["exec_mode = 'subscribe'", "exec_mode = subscribe", "max_threads = default"]) {
          const statement = `SELECT device FROM table(devices) SETTINGS ${given}`;
          equal([statement, (await refusal(run(session, statement))).kind], [statement, "refused-before-send"]);
        }
        const window = `SELECT window_start, count() AS c FROM hop(devices, 1s, 2s) GROUP BY window_start ${LIVE}`;
        const began = performance.now();
        const { warnings } = await run(session, window, { limit: 500, offset: 0 });
        must(/waits for new rows/.test(warnings.join()) && performance.now() - began < 11_000, warnings.join());
        await mustBeIdle();
        for (const statement of WRITES) equal((await refusal(run(session, statement))).kind, "refused-before-send");
        await impl.close(session, context());
        await pause(2_500);
        equal(await state(), before);
      },
    );
  }
  await ask("DROP VIEW v_below");
}
