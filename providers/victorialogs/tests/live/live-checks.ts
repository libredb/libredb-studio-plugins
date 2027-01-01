/**
 * The live check's own checks: the package's built bundle against real servers, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (victorialogs-live.ts writes it) with the bundle's path, the servers' version, ports
 * and credentials, and the moment their lines count back from. It prints one line for each check, never a password, and
 * exits with 1 when one failed.
 */
import { execFileSync } from "node:child_process";
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface Input {
  readonly bundle: string;
  readonly version: string;
  readonly main: number;
  readonly tight: number;
  readonly cluster: number;
  readonly gate: number;
  readonly storage: string;
  readonly user: string;
  readonly password: string;
  readonly token: string;
  readonly now: string;
  readonly crowded: string;
  readonly hour: string;
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;
const functions = record.functions.victorialogs;
const old = input.version === "1.40.0";

const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
/** Everything the package answered or refused, to look for passwords in. */
const seen: string[] = [];
let failed = 0;
let passed = 0;

const socketEgress = {
  lookup: () => (host: string, options: Loose, callback: Loose) => resolve(host, options, callback),
};
const context = () => ({
  deadline: Date.now() + 60_000,
  signal: AbortSignal.timeout(60_000),
  env: { get: () => undefined },
  socketEgress,
});

/** Opens a connection to one of the servers. */
async function open(port: number, fields: object = {}, rest: object = {}): Promise<Loose> {
  const { handle } = await impl.open({
    ...context(),
    engine: "victorialogs",
    connectionId: "live",
    connection: { host: "127.0.0.1", port, ...fields },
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
  return handle;
}

function must(condition: unknown, what: string): void {
  if (condition !== true) throw new Error(what);
}

function equal(actual: unknown, expected: unknown): void {
  const [left, right] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (left !== right) throw new Error(`expected ${right?.slice(0, 300)}, got ${left?.slice(0, 600)}`);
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
const names = (items: Loose[]): string[] => items.map(({ name }) => name);

interface Read {
  readonly columns: string[];
  readonly rows: Record<string, unknown>[];
  readonly warnings: string[];
}

/** Runs a query and takes every row of its page. */
async function read(handle: Loose, statement: string, page?: object, runId?: string): Promise<Read> {
  const answer = await impl.console.execute(handle, { statement, page: page ?? { unlimited: true }, runId }, context());
  const [result] = answer.results;
  const columns: string[] = names(result.columns);
  const cells: unknown[][] = [];
  let end: Loose;
  try {
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- one pull after another, as the host asks.
      const batch = await result.next({ maxRows: 10_000, maxBytes: 1_048_576, measure: () => 100 });
      columns.push(...names(batch.newColumns ?? []));
      cells.push(...batch.rows);
      done = batch.done;
    }
  } finally {
    end = await result.close();
  }
  const rows = cells.map((row) =>
    Object.fromEntries(columns.map((name, at) => [name, row[at]]).filter(([, cell]) => cell !== undefined)),
  );
  const warnings = [...(answer.warnings ?? []), ...(end?.warnings ?? [])].map((each: Loose) => each.message);
  if (rows.length < 100) note([rows, warnings]);
  return { columns, rows, warnings };
}

/** Reads a query to its end as Studio does: a page of `size` rows and one more, then the next. */
async function pages(handle: Loose, statement: string, size = 500): Promise<Record<string, unknown>[]> {
  const all: Record<string, unknown>[] = [];
  for (let more = true; more;) {
    // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
    const { rows } = await read(handle, statement, { limit: size + 1, offset: all.length });
    more = rows.length > size;
    all.push(...rows.slice(0, size));
  }
  return all;
}

/** The rows of a query straight from the server and not through the package. */
async function elsewhere(query: string, tenant: string): Promise<string[]> {
  const [account = "0", project = "0"] = tenant.split(":");
  const response = await fetch(`http://127.0.0.1:${input.main}/select/logsql/query`, {
    method: "POST",
    headers: { accountid: account, projectid: project },
    body: new URLSearchParams({ query }),
  });
  return (await response.text()).split("\n").toSorted();
}

/** How many lines each stream of each tenant has, and which streams there are. */
async function state(): Promise<string> {
  const query = "_time:7d | stats by (_stream_id, _stream) count() lines";
  return JSON.stringify(await Promise.all(TENANTS.map((tenant) => elsewhere(query, tenant))));
}

/** A way to the server that counts what goes through it. */
async function counting() {
  let requests = 0;
  const server = createServer((incoming, response) => {
    requests += 1;
    const { method, headers, url: path } = incoming;
    const onward = httpRequest({ host: "127.0.0.1", port: input.main, method, headers, path }, (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    });
    onward.on("error", () => response.destroy());
    response.on("close", () => onward.destroy());
    incoming.pipe(onward);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    port: (server.address() as AddressInfo).port,
    count: () => requests,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

/** Reads the lines of the tenant 9 through `way`, and says how many requests a page took. */
async function longLines(way: Awaited<ReturnType<typeof counting>>): Promise<void> {
  const large = await open(way.port, { tenant: "9" });
  const numbers = (rows: Record<string, unknown>[]) => rows.map(({ line }) => Number((line as string).split(" ")[0]));
  const page = async (app: string, from: number) => {
    const [asked, started] = [way.count(), performance.now()];
    const { rows } = await read(large, `# since=6h\n{app="${app}"}`, { limit: 501, offset: 0 });
    equal(
      numbers(rows),
      Array.from({ length: 501 }, (_, at) => from - at),
    );
    const seconds = (performance.now() - started) / 1_000;
    console.log(`      the page of ${app} took ${way.count() - asked} requests and ${seconds.toFixed(1)} s`);
    must(way.count() - asked <= 25, "the page took more than 25 requests");
  };
  await page("large", 500);
  await page("jump", 749);
  equal(
    numbers(await pages(large, '# since=6h\n{app="jump"}')),
    Array.from({ length: 750 }, (_, at) => 749 - at),
  );
  await impl.close(large, context());
}

const TENANTS = ["7", "7:2", "8", "9", "10", "11", "12"];
const SHOP = { tenant: "7" };
const before = await state();
let handle: Loose;
await check("the connection opens, and health names the version", async () => {
  handle = await open(input.main, SHOP);
  equal(note(await impl.health(handle, context())).description, `VictoriaLogs ${input.version}`);
  equal(note(await impl.testConnection.check(handle, context())).cautions, []);
});
if (handle === undefined) process.exit(1);

const SIGNS = 'quo"ted\\ \u015f\n2';

await check("the tree lists the stream fields, their values and the columns of one", async () => {
  const { containers } = await tree(handle, { action: "containers" });
  equal(names(containers), ["app", "env", "part"]);
  const { objects } = await tree(handle, { action: "list", container: ["app"], kind: "value" });
  equal(names(objects), ["billing", "burst", "bytes", "clash", "nightly", "odd", SIGNS, "shop", "twins"]);
  equal(objects.find(({ name }: Loose) => name === "shop").rowCount, 3_000);
  equal((await tree(handle, { action: "count", container: ["app"] })).counts, { value: { count: 9 } });
  const { detail } = await tree(handle, { action: "describe", path: ["app", "shop"], kind: "value" });
  equal(names(detail.columns), (await read(handle, '# since=6h limit=1\n{app="shop"}')).columns);
  const { details } = await tree(handle, { action: "describeMany", container: ["app"], kind: "value" });
  equal(details.length, 9);
});

await check("the source of a value is its streams and its fields", async () => {
  const { parts } = note(await impl.objects.source(handle, { path: ["app", "burst"], kind: "value" }, context()));
  equal(
    parts.map(({ id }: Loose) => id),
    ["streams", "fields"],
  );
  equal(JSON.parse(parts[0].text).streams, 4);
  must(JSON.parse(parts[1].text).length >= 5, "fields are missing");
});

await check("a click's query and a generated one run, whatever signs the value has", async () => {
  for (const value of ["billing", SIGNS, "nightly"]) {
    /* oxlint-disable no-await-in-loop -- one value after the other. */
    const { rows, warnings } = await read(handle, functions.victorialogsTable(["app", value]));
    must(rows.length > 0 && rows.every(({ app }) => app === value), `${value} brought ${rows.length} rows`);
    equal(warnings, []);
    equal((await read(handle, functions.victorialogsSelect(["app", value]))).rows.length, rows.length);
    /* oxlint-enable no-await-in-loop */
  }
});

await check("every page as Studio asks for it, both ways, each line once and in order", async () => {
  for (const direction of ["backward", "forward"]) {
    // oxlint-disable-next-line no-await-in-loop -- one direction after the other.
    const rows = await pages(handle, `# since=6h direction=${direction}\n{app="shop"}`);
    const expected = Array.from({ length: 3_000 }, (_, at) => `order ${direction === "forward" ? at : 2_999 - at}`);
    equal(
      rows.map(({ line }) => line),
      expected,
    );
  }
});

/** Reads `query` page by page, both ways: as many lines as there are, each once and in order. */
async function readsWhole(query: string, count: number): Promise<void> {
  for (const direction of ["backward", "forward"]) {
    // oxlint-disable-next-line no-await-in-loop -- one direction after the other.
    const rows = await pages(handle, `# since=6h direction=${direction}\n${query}`);
    const times = rows.map(({ time }) => time as string);
    equal([query, rows.length, new Set(rows.map(({ line }) => line)).size], [query, count, count]);
    equal(times, direction === "forward" ? times.toSorted() : times.toSorted().toReversed());
  }
}

await check("the same with a query inside of the query, whose lines stand on the first page alone", async () => {
  await readsWhole('{app="shop"} app:in("order 2999" | fields app)', 3_000);
  await readsWhole('{app="shop"} app:in("order 0" | fields app)', 3_000);
});

await check("the same behind a pipe that changes the lines of one stream among others", async () => {
  const some = '{env="prod"} -app:nightly';
  await readsWhole(`${some} | unpack_logfmt if (app:billing) from _msg fields (by)`, 4_820);
  await readsWhole(`${some} | fields _time, _msg, amount | drop_empty_fields`, 4_820);
});

await check("1,200 lines at one nanosecond, both ways, with small pages and with none", async () => {
  for (const direction of ["backward", "forward"]) {
    const statement = `# since=6h direction=${direction}\n{app="burst"}`;
    /* oxlint-disable no-await-in-loop -- one read after the other. */
    for (const rows of [await pages(handle, statement), (await read(handle, statement)).rows]) {
      const times = rows.map(({ time }) => time as string);
      equal([rows.length, new Set(rows.map(({ line }) => line)).size], [1_220, 1_220]);
      const sorted = times.toSorted();
      equal(times, direction === "forward" ? sorted : sorted.toReversed());
      must(times[600]?.endsWith(`${input.crowded.slice(-9)}Z`) === true, `${times[600]} lost digits`);
    }
    /* oxlint-enable no-await-in-loop */
  }
});

await check(
  "10,500 lines at one nanosecond: as many as a request may bring, a notice, and the lines behind",
  async () => {
    const crowd = await open(input.main, { tenant: "12" });
    const { rows, warnings } = await read(crowd, '# since=6h\n{app="crowd"}');
    equal(
      rows.slice(-5).map(({ line }) => line),
      ["older 4", "older 3", "older 2", "older 1", "older 0"],
    );
    equal([rows.length, new Set(rows.map(({ line }) => line)).size], [10_005, 10_005]);
    equal(warnings.length, 1);
    must(warnings[0]?.startsWith("One request asks for at most 10,000 lines") === true, String(warnings));
    await impl.close(crowd, context());
  },
);

await check("several streams over the edge of an hour, both ways, with pages and with none", async () => {
  const hours = await open(input.main, { tenant: "10" });
  const iso = (seconds: number) =>
    new Date(Number(BigInt(input.hour) / BigInt(1_000_000)) + seconds * 1_000).toISOString();
  const range = `from=${iso(-1_260)} to=${iso(1_260)}`;
  for (const app of ["turns", "few", "blocks"]) {
    for (const direction of ["backward", "forward"]) {
      const statement = `# ${range} direction=${direction}\n{app="${app}"}`;
      const expected = Array.from({ length: 4_000 }, (_, at) => `line ${direction === "forward" ? at : 3_999 - at}`);
      /* oxlint-disable no-await-in-loop -- one read after the other. */
      const reads = [
        await pages(hours, statement, 50),
        await pages(hours, statement),
        (await read(hours, statement)).rows,
      ];
      /* oxlint-enable no-await-in-loop */
      for (const rows of reads) {
        equal(
          rows.map(({ line }) => line),
          expected,
        );
      }
    }
  }
  await impl.close(hours, context());
});

await check("lines at a whole millisecond, both ways, behind a page and where the range begins", async () => {
  const edges = await open(input.main, { tenant: "11" });
  const at = new Date(Number(BigInt(input.now) / BigInt(1_000_000)) - 100_000).toISOString();
  for (const direction of ["backward", "forward"]) {
    for (const size of [4, 19, 21, 22, 24]) {
      // oxlint-disable-next-line no-await-in-loop -- one read after the other.
      const rows = await pages(edges, `# since=1h direction=${direction}\n{app="edges"}`, size);
      equal([direction, size, new Set(rows.map(({ line }) => line)).size, rows.length], [direction, size, 26, 26]);
    }
    for (const [bound, app, lines] of [
      ["from", "edges", 6 + 0],
      ["from", "before", 40],
      ["to", "edges", 20],
      ["to", "before", 300],
    ] as const) {
      const statement = `# ${bound}=${at} direction=${direction}\n{app="${app}"}`;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const { rows, warnings } = await read(edges, statement);
      equal([bound, app, direction, rows.length, warnings], [bound, app, direction, lines, []]);
    }
  }
  await impl.close(edges, context());
});

await check("a limit says that more match, and only where more do", async () => {
  const cut = await read(handle, '# since=6h limit=500\n{app="billing"}', { limit: 501, offset: 0 });
  equal(cut.rows.length, 500);
  equal(cut.warnings, [
    "The first 500 lines are shown, as limit says, and more match. Raise limit, or leave it out to page through them.",
  ]);
  const whole = await read(handle, '# since=6h limit=600\n{app="billing"}');
  equal([whole.rows.length, whole.warnings], [600, []]);
});

await check("a query without a range says what it read, and an empty one where it looked", async () => {
  const { warnings } = await read(handle, '{app="twins"}');
  must(warnings[0]?.startsWith("No range is written, so the last hour is read, from ") === true, String(warnings));
  const none = await read(handle, '# since=6h\n{app="none"}');
  equal(none.rows, []);
  must(none.warnings[0]?.startsWith("The server answers no matching line between ") === true, String(none.warnings));
  equal((await read(handle, '{app="nightly"}')).rows, []);
  equal((await read(handle, '# since=6h\n{app="nightly"}')).rows.length, 1);
});

await check("a range that stands in the query is read as it is written", async () => {
  const own = await read(handle, '_time:6h {app="nightly"}');
  equal([own.rows.length, own.warnings], [1, []]);
  equal((await pages(handle, '_time:6h {app="shop"}')).length, 3_000);
  const both = await read(handle, '# since=40m\n_time:6h {app="shop"}');
  must(both.rows.length > 1_000 && both.rows.length <= 2_400, `${both.rows.length} lines of 40 minutes`);
  const none = await read(handle, '_time:6h {app="none"}');
  must(none.warnings[0]?.startsWith("The server answers no matching line between ") === true, String(none.warnings));
  equal((await read(handle, '_time:6h {app="shop"} | stats count() lines')).rows, [{ lines: 3_000 }]);
});

await check("the fields of a line are columns, and its text is what was sent", async () => {
  const { columns, rows: clash } = await read(handle, '# since=6h\n{app="clash"}');
  equal(columns.slice(0, 2), ["time", "line"]);
  const [row = {}] = clash;
  const cells = ["line", "line (2)", "time (2)", "constructor", "id"].map((name) => row[name]);
  equal(cells, ["inner", "another", "yesterday", "c", "9007199254740993"]);
  equal((await read(handle, '# since=6h\n{app="twins"}')).rows.length, 3);
  const { rows } = await read(handle, '# since=6h direction=forward\n{app="odd"}');
  const lines = rows.map(({ line }) => line as string);
  for (const line of [
    "\u001b[31merror\u001b[0m in \u001b[1mred\u001b[0m",
    "Exception in thread main\n\tat com.example.Main(Main.java:5)\n\tat java.base",
    "nul \u0000 and bell \u0007",
  ]) {
    must(lines.includes(line), `${JSON.stringify(line)} is gone`);
  }
  must(
    lines.some((line) => line.length === 200_000),
    "the long line is cut",
  );
  const [bytes = {}] = (await read(handle, '# since=6h\n{app="bytes"}')).rows;
  equal(bytes.line, "raw \ufffd\ufffd bytes");
});

await check("signs of a form stay inside the query", async () => {
  for (const text of ["&limit=5", "?a=b#c", "100%26", "a+b\\nc", "\r"]) {
    const query = `{app="shop"} -${JSON.stringify(text)}`;
    // oxlint-disable-next-line no-await-in-loop -- one text after the other.
    equal((await read(handle, `# since=6h\n{app="shop"} ${JSON.stringify(text)}`)).rows, []);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    equal((await read(handle, `# since=6h limit=7\n${query} # a comment`)).rows.length, 7);
  }
});

await check("a query of rows is read whole, and one that is cut says so", async () => {
  const levels = await read(handle, '# since=6h\n{app="shop"} | stats by (level) count() lines | sort by (level)');
  equal(levels.rows, [
    { level: "error", lines: 60 },
    { level: "info", lines: 2_940 },
  ]);
  const cut = await read(handle, '# since=6h limit=5\n{app="shop"} | fields path');
  equal([cut.rows.length, cut.warnings], [5, ["The first 5 rows are shown, as limit says, and there are more."]]);
  const wide = await open(input.main, { tenant: "8" });
  const pods = await read(wide, "# since=6h\n* | uniq by (pod)");
  equal(pods.rows.length, 10_000);
  must(pods.warnings[0]?.startsWith("The first 10,000 rows are shown, and there are more.") === true, "no notice");
  await impl.close(wide, context());
  const moved = await read(handle, '# since=6h limit=5\noptions(time_offset=1m) {app="shop"}');
  equal([moved.rows.length, moved.warnings.length], [5, 1]);
  for (const pipe of old ? ["block_stats"] : ["block_stats", "query_stats"]) {
    // oxlint-disable-next-line no-await-in-loop -- one pipe after the other.
    must((await read(handle, `# since=6h\n{app="shop"} | ${pipe}`)).rows.length > 0, `${pipe} brought no row`);
  }
});

await check("step makes a table over time", async () => {
  const { columns, rows, warnings } = await read(
    handle,
    '# since=1h step=5m\n{app=~"shop|billing"} | stats by (app) count() lines',
  );
  equal(columns.toSorted(), ['lines {app="billing"}', 'lines {app="shop"}', "time"]);
  equal(warnings, []);
  const sum = (name: string) => rows.reduce((all, row) => all + Number(row[name] ?? 0), 0);
  const shop = sum('lines {app="shop"}');
  must(shop > 2_900 && shop <= 3_000 && rows.length >= 10, `${shop} lines in ${rows.length} steps`);
  equal(sum('lines {app="billing"}'), 600);
  equal(
    await refusal(read(handle, '# since=1h step=5m\n{app="shop"}')),
    "step asks for a table over time, and this query has no | stats at its end. Add one, or take step out.",
  );
});

await check("the overview has the server's own figures", async () => {
  const { overview } = note(await impl.monitoring.panel(handle, { panel: "overview" }, context()));
  equal(overview.version, input.version);
  equal(
    overview.metrics.map(({ id, value }: Loose) => [id, value]),
    [
      ["stream-fields", 3],
      ["lines", 4_837],
      ["streams", 12],
    ],
  );
});

await check("a tenant is read alone", async () => {
  const apps = async (tenant: string) => {
    const of = await open(input.main, { tenant });
    const { rows } = await read(of, '# since=6h\n{app=~"ledger|twins"}');
    await impl.close(of, context());
    return [...new Set(rows.map(({ app }) => app))];
  };
  equal([await apps("7"), await apps("7:0"), await apps("7:2")], [["twins"], ["twins"], ["ledger"]]);
  for (const fields of [{}, { tenant: "404" }]) {
    // oxlint-disable-next-line no-await-in-loop -- one tenant after the other.
    const nobody = await open(input.main, fields);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const { cautions } = note(await impl.testConnection.check(nobody, context()));
    equal(
      cautions.map(({ id }: Loose) => id),
      ["nothing-there"],
    );
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await impl.close(nobody, context());
  }
});

await check("a stream field of 12,000 values lists 10,000 of them and says so", async () => {
  const wide = await open(input.main, { tenant: "8" });
  const { counts } = await tree(wide, { action: "count", container: ["pod"] });
  equal(counts.value, {
    count: 10_000,
    sampledFrom: "10,000 of more values, which the server chose; find the others with a query",
  });
  const { objects } = await impl.objects.tree(wide, { action: "list", container: ["pod"], kind: "value" }, context());
  equal([objects.length, new Set(names(objects)).size, objects[0].rowCount], [10_000, 10_000, undefined]);
  await impl.close(wide, context());
});

await check("a page of 501 lines of 200 KB, and 600 lines of 15 KB behind 150 short ones", async () => {
  const way = await counting();
  try {
    await longLines(way);
  } finally {
    way.close();
  }
});

await check("the same text run again over another range says so on each page behind the first", async () => {
  const statement = '# since=6h\n{app="shop"}';
  const page = (offset: number) => read(handle, statement, { limit: 501, offset });
  const alone = await open(input.main, SHOP);
  for (const offset of [0, 500, 1_000]) {
    // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
    equal((await read(alone, statement, { limit: 501, offset })).warnings, []);
  }
  await impl.close(alone, context());
  await page(0);
  equal((await page(0)).warnings, []);
  for (const offset of [500, 1_000, 1_500]) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const { rows, warnings } = await page(offset);
    equal([rows.length, warnings.length], [501, 1]);
    must(warnings[0]?.startsWith("This page goes on in the newest run of this query, from ") === true, warnings[0]!);
  }
});

await check("a server with low limits is read, or says which limit it was", async () => {
  const tight = await open(input.tight);
  equal((await pages(tight, '# since=1h\n{app="a"}')).length, 1_800);
  const long = await refusal(read(tight, '# since=1d\n{app="a"}'));
  must(long.includes("too big time range") && long.endsWith("Write a shorter range in the first line."), long);
  if (!old) {
    equal(
      await refusal(read(tight, `# since=1h\n{app="a"} -"${"x".repeat(300)}"`)),
      "The query is longer than the 300 bytes this server takes. Shorten it.",
    );
  }
  const { cautions } = note(await impl.testConnection.check(tight, context()));
  equal(
    cautions.map(({ id }: Loose) => id),
    ["tree-refused"],
  );
  await impl.close(tight, context());
});

const STORAGE_GONE = "Part of the server's storage does not answer, so the server refuses the query.";
// The older version does not say whether an answer is of a part of the storage.
const PARTIAL = old
  ? "The query's own options allow an answer from a part of the storage, and this server does not say whether this is one."
  : "Part of the server's storage did not answer, so lines may be missing here. The query's own options allow such an answer.";

await check("a cluster is read, and says on each page where a part of its storage is gone", async () => {
  const cluster = await open(input.cluster);
  const statement = '# since=1h\n{app="a"}';
  const allowing = '# since=1h\noptions(allow_partial_response=true) {app="a"}';
  const page = (text: string, offset: number) => read(cluster, text, { limit: 501, offset });
  equal((await pages(cluster, statement)).length, 1_800);
  equal((await page(statement, 0)).rows.length, 501);
  // The same text over another range is told of too, so a page of each run is asked for once.
  const whole = await page(allowing, 0);
  equal([whole.rows.length, whole.warnings], [501, old ? [PARTIAL] : []]);
  execFileSync("docker", ["stop", "--time", "5", input.storage], { stdio: "ignore" });
  try {
    equal(await refusal(page(statement, 500)), STORAGE_GONE);
    equal(await refusal(page(statement, 0)), STORAGE_GONE);
    equal((await page(allowing, 500)).warnings, [PARTIAL]);
    equal((await page(allowing, 0)).warnings, [PARTIAL]);
    const counted = await read(cluster, `${allowing} | stats count() lines`);
    equal(counted.warnings, [PARTIAL.replace("so lines", "so rows")]);
    equal(await refusal(tree(cluster, { action: "containers" })), STORAGE_GONE);
    const later = await open(input.cluster);
    equal((await read(later, allowing, { limit: 501, offset: 0 })).warnings, [PARTIAL]);
    equal(note(await impl.testConnection.check(later, context())).cautions[0]?.id, "tree-refused");
    await impl.close(later, context());
  } finally {
    execFileSync("docker", ["start", input.storage], { stdio: "ignore" });
  }
  for (let tries = 0; tries < 60; tries += 1) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only while the node starts.
    const lines = await read(cluster, statement).then(
      ({ rows }) => rows.length,
      () => 0,
    );
    if (lines === 1_800) break;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await new Promise((done) => setTimeout(done, 500));
  }
  equal((await pages(cluster, statement)).length, 1_800);
  await impl.close(cluster, context());
});

await check("the gateway lets in a user and a token, under its path", async () => {
  for (const signIn of [{ user: input.user, password: input.password }, { password: input.token }]) {
    /* oxlint-disable no-await-in-loop -- one sign-in after the other. */
    const gate = await open(input.gate, { apiPath: "/logs", ...SHOP, ...signIn });
    equal((await pages(gate, '# since=6h\n{app="burst"}')).length, 1_220);
    equal(names((await tree(gate, { action: "containers" })).containers).length, 3);
    const long = (signs: number) => `# since=6h limit=7\n{app="shop"} -"${"x".repeat(signs)}"`;
    equal((await read(gate, long(12_000))).rows.length, 7);
    const longer = read(gate, long(20_000));
    if (old) equal((await longer).rows.length, 7);
    else equal(await refusal(longer), "The query is longer than the 16,384 bytes this server takes. Shorten it.");
    await impl.close(gate, context());
    /* oxlint-enable no-await-in-loop */
  }
});

await check("the gateway refuses a wrong sign-in, another path and a redirect", async () => {
  const at = (apiPath: string, fields: object) => refusal(open(input.gate, { apiPath, ...fields }));
  const right = { user: input.user, password: input.password };
  equal(
    await at("/logs", { ...right, password: "wrong-password" }),
    "The server refused the user name, the password or the token.",
  );
  equal(await at("/logs", { password: "wrong-token" }), "The server refused the user name, the password or the token.");
  must((await at("/logs", {})).startsWith("The server asks for a sign-in"), "nothing was asked for");
  must((await at("/other", right)).includes("Check Path prefix"), "the path is not named");
  must((await refusal(open(input.main, { apiPath: "/other" }))).includes("Check Path prefix"), "the path is not named");
  const moved = await at("/moved", right);
  must(moved.includes("redirect"), moved);
});

await check("a mistake is told in the server's words, and one of the first line before anything is sent", async () => {
  const mistake = await refusal(read(handle, '{app="shop"} | stats by'));
  must(mistake.includes("| stats by") && mistake.length < 400, mistake);
  equal(
    await refusal(read(handle, '# since=6x\n{app="shop"}')),
    "since takes a duration such as 90s, 6h, 1h30m or 7d, at most 3,650 days. Nothing was sent.",
  );
});

await check("a cancel ends its run at once", async () => {
  const large = await open(input.main, { tenant: "9" });
  // Each of the 200,000 characters of each line is replaced again and again, which takes the server seconds.
  const pipe = ' | replace_regexp ("(x|xx|[a-z])", "x") at _msg';
  const slow = `# since=6h\n{app="large"}${pipe.repeat(24)} | filter "${runtime}"`;
  const started = performance.now();
  const ended = refusal(read(large, slow, undefined, "live-run")).catch((error: Error) => error.message);
  await new Promise((done) => setTimeout(done, 500));
  equal(await impl.console.cancel(large, { runId: "live-run" }, context()), { cancelled: true });
  must((await ended).startsWith("The request was cancelled."), await ended);
  const ms = performance.now() - started;
  must(ms < 1_500, `the run took ${Math.round(ms)} ms to end`);
  equal(await impl.console.cancel(large, { runId: "live-run" }, context()), { cancelled: false });
  await impl.close(large, context());
});

await check("the lines and the streams are what they were before", async () => {
  equal(await state(), before);
});

await check(`no password in anything that was answered or refused (${seen.length} answers)`, async () => {
  const everything = seen.join("\n");
  const forms = [input.password, input.token, btoa(`${input.user}:${input.password}`)];
  equal(forms.filter((form) => everything.includes(form)).length, 0);
});

await impl.close(handle, context());
console.log(`VictoriaLogs ${input.version} on ${runtime}: ${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
