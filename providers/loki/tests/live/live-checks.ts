/**
 * The live check's own checks: the package's built bundle against real servers, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (loki-live.ts writes it) with the bundle's path, the servers' version, ports and
 * credentials, and the moment their lines count back from. It prints one line for each check, never a password, and
 * exits with 1 when one failed.
 */
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface Input {
  readonly bundle: string;
  readonly version: string;
  readonly main: number;
  readonly tight: number;
  readonly gate: number;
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
const functions = record.functions.loki;
const old = input.version === "3.0.0";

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
    engine: "loki",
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

/** A server's answer to another client, as text. */
async function elsewhere(path: string, params: Record<string, string>, tenant = "shop"): Promise<string> {
  const url = `http://127.0.0.1:${input.main}/loki/api/v1/${path}?${new URLSearchParams(params)}`;
  const response = await fetch(url, { headers: { "x-scope-orgid": tenant } });
  return response.text();
}

/** How many lines each stream of both tenants has, and which streams there are. */
async function state(): Promise<string> {
  const end = String(BigInt(input.now) + BigInt(3_600_000_000_000));
  const start = String(BigInt(input.now) - BigInt(600_000_000_000_000));
  const asked = ["shop", "bank"].flatMap((tenant) => [
    elsewhere("query", { query: 'sum by (app) (count_over_time({app=~".+"}[7d]))', time: end }, tenant),
    elsewhere("series", { "match[]": '{app=~".+"}', start, end }, tenant),
  ]);
  const [lines, streams, bankLines, bankStreams] = (await Promise.all(asked)).map((text) => JSON.parse(text).data);
  // The server writes the labels of a stream in no order of its own.
  const plain = (labels: object) => Object.entries(labels).toSorted(([a], [b]) => (a < b ? -1 : 1));
  const sorted = (items: Loose[]) =>
    items.map((each) => JSON.stringify(each.metric ? [plain(each.metric), each.value[1]] : plain(each))).toSorted();
  return JSON.stringify([sorted(lines.result), sorted(streams), sorted(bankLines.result), sorted(bankStreams)]);
}

const SHOP = { tenant: "shop" };
const before = await state();
let handle: Loose;
await check("the connection opens, and health names the version", async () => {
  handle = await open(input.main, SHOP);
  equal(note(await impl.health(handle, context())).description, `Loki ${input.version}`);
  equal(note(await impl.testConnection.check(handle, context())).cautions, []);
});
if (handle === undefined) process.exit(1);

await check("the tree lists the labels, their values and the columns of one", async () => {
  const { containers } = await tree(handle, { action: "containers" });
  equal(names(containers), ["app", "env", "namespace", "part", "service_name"]);
  const { objects } = await tree(handle, { action: "list", container: ["app"], kind: "value" });
  equal(names(objects), [
    "billing",
    "burst",
    "bytes",
    "clash",
    "nightly",
    "odd",
    'quo"ted\\ \u015f\n2',
    "shop",
    "twins",
  ]);
  equal((await tree(handle, { action: "count", container: ["app"] })).counts, { value: { count: 9 } });
  const { detail } = await tree(handle, { action: "describe", path: ["app", "shop"], kind: "value" });
  const types = Object.fromEntries(detail.columns.map(({ name, type }: Loose) => [name, type]));
  equal([types.time, types.line, types.app, types.env], ["timestamp", "string", "label", "label"]);
  equal([types.ms, types.path], ["int", "string"]);
  // The older version detects no field in the metadata of a line.
  equal(types.trace_id, old ? undefined : "string");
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
  must(Array.isArray(JSON.parse(parts[1].text)), "the fields are no list");
});

await check("a click's query and a generated one run, whatever signs the value has", async () => {
  for (const value of ["billing", 'quo"ted\\ \u015f\n2', "nightly"]) {
    /* oxlint-disable no-await-in-loop -- one value after the other. */
    const { rows, warnings } = await read(handle, functions.lokiTable(["app", value]));
    must(rows.length > 0 && rows.every(({ app }) => app === value), `${value} brought ${rows.length} rows`);
    equal(warnings, []);
    equal((await read(handle, functions.lokiSelect(["app", value]))).rows.length, rows.length);
    /* oxlint-enable no-await-in-loop */
  }
});

await check("every page as Studio asks for it, both ways, each line once and in order", async () => {
  for (const direction of ["backward", "forward"]) {
    // oxlint-disable-next-line no-await-in-loop -- one direction after the other.
    const rows = await pages(handle, `# since=6h direction=${direction}\n{app="shop"}`);
    const orders = rows.map(({ line }) => Number(JSON.parse(line as string).msg.slice(6)));
    const expected = Array.from({ length: 3_000 }, (_, at) => (direction === "forward" ? at : 2_999 - at));
    equal(orders, expected);
  }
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

await check("several streams over the edge of an hour, both ways, with pages and with none", async () => {
  const hours = await open(input.main, { tenant: "hours" });
  const iso = (seconds: bigint) =>
    new Date(Number(BigInt(input.hour) / BigInt(1_000_000)) + Number(seconds) * 1_000).toISOString();
  const range = `from=${iso(-BigInt(1_260))} to=${iso(BigInt(1_260))}`;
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
        const lines = rows.map(({ line }) => line);
        equal([app, direction, new Set(lines).size, lines.length], [app, direction, 4_000, 4_000]);
        equal(lines, expected);
      }
    }
  }
  await impl.close(hours, context());
});

await check("lines at a whole millisecond, both ways, behind a page and where the range begins", async () => {
  const edges = await open(input.main, { tenant: "edges" });
  const at = new Date(Number(BigInt(input.now) / BigInt(1_000_000)) - 100_000).toISOString();
  for (const direction of ["backward", "forward"]) {
    for (const size of [4, 19, 21, 22, 24]) {
      // oxlint-disable-next-line no-await-in-loop -- one read after the other.
      const rows = await pages(edges, `# since=1h direction=${direction}\n{app="edges"}`, size);
      equal([direction, size, new Set(rows.map(({ line }) => line)).size, rows.length], [direction, size, 26, 26]);
    }
    for (const [app, lines] of [
      ["edges", 6],
      ["before", 40],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const { rows, warnings } = await read(edges, `# from=${at} direction=${direction}\n{app="${app}"}`);
      equal([app, direction, rows.length, warnings], [app, direction, lines, []]);
      equal(
        rows.every(({ line }) => (line as string).startsWith("line ")),
        true,
      );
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

await check("the labels of a stream, of a line and of a parser are columns", async () => {
  const { columns, rows } = await read(handle, '# since=6h limit=5\n{app="shop"} | json | ms >= 0');
  equal(columns.slice(0, 2), ["time", "line"]);
  const [row = {}] = rows;
  for (const name of ["app", "env", "namespace", "trace_id", "user", "level", "ms", "path", "msg"]) {
    must(typeof row[name] === "string", `${name} is no cell`);
  }
  const clash = (await read(handle, '# since=6h\n{app="clash"} | json')).rows[0] ?? {};
  equal([clash["line (2)"], clash["time (2)"]], ["meta line", "meta time"]);
  equal([clash.env, clash.env_extracted], ["test", "parsed"]);
  // The older version keeps one of the lines whose metadata alone differs.
  equal((await read(handle, '# since=6h\n{app="twins"}')).rows.length, old ? 1 : 3);
});

await check("a line is the text that was sent", async () => {
  const { rows } = await read(handle, '# since=6h direction=forward\n{app="odd"}');
  const lines = rows.map(({ line }) => line as string);
  must(lines.includes("\u001b[31merror\u001b[0m in \u001b[1mred\u001b[0m"), "the colours are gone");
  must(
    lines.includes("Exception in thread main\n\tat com.example.Main(Main.java:5)\n\tat java.base"),
    "a line break is gone",
  );
  must(lines.includes("nul \u0000 and bell \u0007"), "a control sign is gone");
  must(
    lines.some((line) => line.length === 200_000),
    "the long line is cut",
  );
  const [own = {}] = (await read(handle, '# since=6h\n{app="odd"} |= "yesterday" | json')).rows;
  equal(own.id, "9007199254740993");
  const [bytes = {}] = (await read(handle, '# since=6h\n{app="bytes"}')).rows;
  equal(bytes.line, "raw \ufffd\ufffd bytes");
});

await check("signs of an address stay inside the query", async () => {
  for (const text of ["&limit=5", "?a=b#c", "100%26", "a+b\\nc"]) {
    // oxlint-disable-next-line no-await-in-loop -- one text after the other.
    equal((await read(handle, `# since=6h\n{app="shop"} |= "${text}"`)).rows, []);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    equal((await read(handle, `# since=6h limit=7\n{app="shop"} != "${text}"`)).rows.length, 7);
  }
});

await check("a metric query is an instant or a range", async () => {
  const instant = await read(handle, 'sum by (path) (count_over_time({app="shop"} | json [1h]))');
  equal(instant.columns, ["time", "path", "value"]);
  equal(
    instant.rows.map(({ path }) => path).toSorted(),
    Array.from({ length: 7 }, (_, at) => `/api/${at}`),
  );
  equal(
    instant.rows.reduce((sum, { value }) => sum + (value as number), 0),
    3_000,
  );
  const range = await read(handle, '# since=1h step=5m\nsum by (app) (count_over_time({app=~"shop|billing"}[5m]))');
  equal(range.columns.toSorted(), ["time", '{app="billing"}', '{app="shop"}']);
  // Lines of fifty minutes reach into eleven steps of five, and into ten where they begin right at one.
  must([10, 11].includes(range.rows.length), `${range.rows.length} instants`);
  equal((await read(handle, "1 + 1")).rows, [{ value: 2 }]);
  equal((await read(handle, "vector(1) / 0")).rows[0]?.value, "NaN");
});

await check("the overview has the server's own figures", async () => {
  const { overview } = note(await impl.monitoring.panel(handle, { panel: "overview" }, context()));
  equal(overview.version, input.version);
  must(overview.tableCount >= 9, `${overview.tableCount} values`);
  const figures = Object.fromEntries(overview.metrics.map(({ id, value }: Loose) => [id, value]));
  equal(figures, { labels: 5, ...(old ? {} : { "line-limit": 5_000, "series-limit": 500 }) });
});

await check("a tenant is read alone, and two together", async () => {
  const apps = async (tenant: string) => {
    const of = await open(input.main, { tenant });
    const { rows } = await read(of, '# since=6h\n{app=~"ledger|twins"}');
    await impl.close(of, context());
    return [...new Set(rows.map(({ app }) => app))].toSorted();
  };
  equal(
    [await apps("shop"), await apps("bank"), await apps("shop|bank")],
    [["twins"], ["ledger"], ["ledger", "twins"]],
  );
  equal(await refusal(open(input.main)), "This server asks for a tenant: write it in Tenant.");
  const nobody = await open(input.main, { tenant: "nobody" });
  const { cautions } = note(await impl.testConnection.check(nobody, context()));
  equal(
    cautions.map(({ id }: Loose) => id),
    ["nothing-there"],
  );
  await impl.close(nobody, context());
});

await check("a label of 12,000 values lists the first 10,000 and says so", async () => {
  const wide = await open(input.main, { tenant: "wide" });
  const { counts } = await tree(wide, { action: "count", container: ["pod"] });
  equal(counts.value, {
    count: 10_000,
    sampledFrom: "the first 10,000 of 12,000; the others are read with a query",
  });
  const { objects } = await impl.objects.tree(wide, { action: "list", container: ["pod"], kind: "value" }, context());
  equal([objects.length, objects[0].name, objects.at(-1).name], [10_000, "pod-000000", "pod-009999"]);
  await impl.close(wide, context());
});

await check("30 lines of 200,000 characters and a short older one are read, each of them", async () => {
  const large = await open(input.main, { tenant: "large" });
  const newest = [2, 1, 0].flatMap((part) => Array.from({ length: 10 }, (_, at) => String(part * 10 + 9 - at)));
  for (const statement of ['# since=6h\n{app="large"}', '# since=6h limit=100\n{app="large"}']) {
    // oxlint-disable-next-line no-await-in-loop -- one read after the other.
    const { rows } = await read(large, statement);
    equal(
      rows.map(({ line }) => (line as string).split(" ")[0]),
      [...newest, "short"],
    );
  }
  await impl.close(large, context());
});

await check("600 lines of 15,000 characters behind 150 short ones come page by page, and whole", async () => {
  const large = await open(input.main, { tenant: "large" });
  const statement = '# since=6h\n{app="jump"}';
  for (const rows of [await pages(large, statement), (await read(large, statement)).rows]) {
    equal(
      rows.map(({ line }) => Number((line as string).split(" ")[0])),
      Array.from({ length: 750 }, (_, at) => 749 - at),
    );
  }
  await impl.close(large, context());
});

await check("a server with low limits is read to its end, or says which limit it was", async () => {
  const tight = await open(input.tight);
  equal((await pages(tight, '# since=1h\n{app="a"}')).length, 1_800);
  equal((await read(tight, '# since=1h limit=450\n{app="a"}')).rows.length, 450);
  const long = await refusal(read(tight, '# since=1d\n{app="a"}'));
  must(long.includes("2h") && long.endsWith("Write a shorter range in the first line."), long);
  for (const [text, word] of [
    ['sum by (n) (count_over_time({app="a"}[5m]))', "series"],
    ['# since=1h\n{n="1"}', "app"],
    ['count_over_time({app="a"}[1h])', "30m"],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one text after the other.
    const said = await refusal(read(tight, text));
    must(said.includes(word) && said.length < 500, said);
  }
  const { cautions } = note(await impl.testConnection.check(tight, context()));
  equal(
    cautions.map(({ id }: Loose) => id),
    ["tree-refused"],
  );
  await impl.close(tight, context());
});

await check("the gateway lets in a user and a token, under its path", async () => {
  const signIns = [{ user: input.user, password: input.password }, { password: input.token }];
  for (const signIn of signIns) {
    /* oxlint-disable no-await-in-loop -- one sign-in after the other. */
    const gate = await open(input.gate, { apiPath: "/logs", ...signIn });
    equal((await pages(gate, '# since=6h\n{app="burst"}')).length, 1_220);
    equal(names((await tree(gate, { action: "containers" })).containers).length, 5);
    const long = `# since=6h\n{app="shop"} != "${"x".repeat(9_000)}"`;
    equal(
      await refusal(read(gate, long)),
      "The query makes an address longer than the server or its gateway takes. Shorten it.",
    );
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
  const moved = await at("/moved", right);
  must(moved.includes("redirect"), moved);
});

await check("a mistake is told in the server's words, and one of the first line before anything is sent", async () => {
  const mistake = await refusal(read(handle, "{app=shop}"));
  must(mistake.includes("parse error") && mistake.length < 400, mistake);
  equal(
    await refusal(read(handle, '# since=6x\n{app="shop"}')),
    "since takes a duration such as 90s, 6h, 1h30m or 7d, at most 3,650 days. Nothing was sent.",
  );
});

await check("a cancel ends its run at once", async () => {
  const large = await open(input.main, { tenant: "large" });
  // Each of the 200,000 characters of each line is replaced again and again, which takes the server seconds.
  const stage =
    ' | line_format `{{ __line__ | replace "x" "xx" | replace "xx" "x" | regexReplaceAll "(x|xx|[a-z])" "x" }}`';
  const slow = `# since=1h\n{app="large"}${stage.repeat(24)} |= "${runtime}"`;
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
console.log(`Loki ${input.version} on ${runtime}: ${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
