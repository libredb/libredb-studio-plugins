/**
 * Live Apache Cassandra check: a large result is read page by page as Studio asks for it, and every value as before.
 *
 * The node of tests/integration/rows-as-asked.test.ts sends what a test writes down. This script drives the same calls,
 * the package's served record and the SDK's own pump, against a real one, which decides itself how it answers a page
 * size, how much a page of large rows takes and what a conditional write answers. After each case the session answers
 * its next statement, and over all of them the process never held a result.
 *
 * It is NOT in `bun scripts/run-tests.ts`: the runner excludes `tests/live/` by name (`EXCLUDED` in
 * `scripts/runner/discover.ts`).
 * CI runs it in the "Apache Cassandra live checks" job of .github/workflows/live-checks.yml, under Bun and then under
 * Node through `bun build --target=node`, there with an old space that 500 rows of 315 KB held at once do not fit.
 * It needs Docker and nothing else, from providers/cassandra:
 *
 *   bun run live:large-result
 *
 * The container runs under `--memory 3g` with a Java heap of 1200 MiB: a server whose heap runs out under the large reads
 * fails one of them ("0 replicas responded, 1 failed") and goes on. It takes one to two minutes to start, publishes on a
 * loopback port Docker picks, and its name carries a per-run suffix. `LIBREDB_LIVE_CASSANDRA_CONTAINER_PREFIX` replaces
 * the name's prefix for a local run. A failed check prints the last 60 lines of the server's log.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  BATCH_MAX_BYTES,
  type CallContext,
  defineProvider,
  type ExecuteAnswer,
  type OpenContext,
  type Page,
  PAGE_MAX_BYTES,
  type PageBound,
  pumpPage,
  type ResultSource,
  staysTextWarning,
} from "@libredb/provider-sdk/calls";
import { serve } from "@libredb/provider-sdk/testing";
import { Client } from "cassandra-driver";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { CASSANDRA_FUNCTIONS } from "../../src/overlay";
import { cassandraProviderImpl } from "../../src/provider";

const CONTAINER = `${process.env.LIBREDB_LIVE_CASSANDRA_CONTAINER_PREFIX ?? "libredb-live-large-result-cassandra"}-${randomBytes(4).toString("hex")}`;

const MIB = 1_048_576;
const EVERY_ROW: PageBound = { unlimited: true };
/** The rows of `lab.documents`, about 315 KB each: 150 MB in the one page they fit. */
const DOCUMENTS = 500;
/** The rows of `lab.wide`, 4 MB each. */
const WIDE = 20;
/** The rows of `lab.small`: more than one page of the driver's own size. */
const SMALL = 20_000;
/** The rows of `lab.typed`, each with 20 KB beside its values: more than is read of one page. */
const TYPED = 400;
/** The maps in the list of each large row of `lab.maps`: 7 MB, and more items than a row shows as values. */
const MAPS = 300_000;
/** One of them. */
const ONE_MAP = { 34: 1 };
/** The most this process may grow over its start: a page of 32 MiB twice over, and what the runtime takes beside it. */
const GROWTH_MAX_MIB = 400;

/** One value of each type, as CQL writes it, and the JSON of what it crosses as. */
const VALUES: readonly (readonly [type: string, literal: string, expected: unknown])[] = [
  ["ascii", "'abc'", "abc"],
  ["bigint", "9223372036854775807", "9223372036854775807"],
  ["blob", "0x00ff10", { 0: 0, 1: 255, 2: 16 }],
  ["boolean", "true", true],
  ["date", "'2026-12-28'", "2026-12-28"],
  ["decimal", "12345678901234567890.123456789", "12345678901234567890.123456789"],
  ["double", "-2.5E-7", -2.5e-7],
  ["duration", "1mo2d3h", "1mo2d3h"],
  ["float", "1.5", 1.5],
  ["inet", "'10.0.0.1'", "10.0.0.1"],
  ["int", "-2147483648", -2147483648],
  ["smallint", "-32768", -32768],
  ["text", "'\u0131\u015f\u0131k \u6f22\u5b57 \u{1f9ed}'", "\u0131\u015f\u0131k \u6f22\u5b57 \u{1f9ed}"],
  ["time", "'01:02:03.456789012'", "01:02:03.456789012"],
  ["timestamp", "'2026-12-28T01:02:03.456Z'", "2026-12-28T01:02:03.456Z"],
  ["timeuuid", "12151fd2-7586-11e9-8f9e-2a86e4085a59", "12151fd2-7586-11e9-8f9e-2a86e4085a59"],
  ["tinyint", "-128", -128],
  ["uuid", "550e8400-e29b-41d4-a716-446655440000", "550e8400-e29b-41d4-a716-446655440000"],
  ["varint", "123456789012345678901234567890", "123456789012345678901234567890"],
  ["list<int>", "[1, 2]", [1, 2]],
  ["set<text>", "{'a', 'b'}", ["a", "b"]],
  ["map<text, int>", "{'a': 1}", { a: 1 }],
  ["tuple<int, text>", "(1, 'x')", [1, "x"]],
  ["frozen<lab.address>", "{street: 'x', number: 7}", { street: "x", number: 7 }],
  ["vector<float, 3>", "[1, 2.5, -3]", [1, 2.5, -3]],
  ["text", "null", null],
];

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The last lines the server logged, or why there are none. */
function serverLog(): string {
  const { stdout, stderr, status } = spawnSync("docker", ["logs", "--tail", "60", CONTAINER], { encoding: "utf8" });
  return status === 0 ? `${stdout}${stderr}` : `no log of the server: ${stderr}`;
}

/** Starts the node, and answers the host port of its 9042. It is ready later, see `loaded`. */
function startCassandra(): number {
  docker([
    "run",
    "-d",
    "--rm",
    "--name",
    CONTAINER,
    "--memory",
    "3g",
    "--cpus",
    "1",
    "-e",
    "MAX_HEAP_SIZE=1200M",
    "-e",
    "HEAP_NEWSIZE=128M",
    "-p",
    "127.0.0.1::9042",
    "cassandra:5.0.9",
  ]);
  const binding = docker(["port", CONTAINER, "9042/tcp"]).trim().split("\n")[0] ?? "";
  const port = Number(binding.slice(binding.lastIndexOf(":") + 1));
  if (!Number.isInteger(port) || port <= 0) throw new Error(`Docker published no port for ${CONTAINER}: "${binding}"`);
  return port;
}

/** A client of the driver's own, once the node answers. */
async function connected(port: number): Promise<Client> {
  let lastError: unknown;
  for (let i = 0; i < 180; i += 1) {
    const client = new Client({
      contactPoints: [`127.0.0.1:${port}`],
      localDataCenter: "datacenter1",
      socketOptions: { readTimeout: 120_000 },
    });
    try {
      // oxlint-disable-next-line no-await-in-loop -- the node is polled until it answers.
      await client.connect();
      return client;
    } catch (error) {
      lastError = error;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await client.shutdown();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await sleep(1000);
    }
  }
  throw new Error(`the live Cassandra container did not answer: ${lastError}`);
}

/** Runs `write` for 0 to `count` - 1, `together` at a time. */
async function each(count: number, together: number, write: (n: number) => Promise<unknown>): Promise<void> {
  for (let from = 0; from < count; from += together) {
    // oxlint-disable-next-line no-await-in-loop -- as many writes at once as the small node takes.
    await Promise.all(Array.from({ length: Math.min(together, count - from) }, (_, index) => write(from + index)));
  }
}

/** Makes the tables the cases read. */
async function loaded(port: number): Promise<void> {
  const client = await connected(port);
  const run = (cql: string, values?: unknown[]) => client.execute(cql, values, { prepare: values !== undefined });
  await run("CREATE KEYSPACE lab WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1}");
  await run("CREATE TYPE lab.address (street text, number int)");
  const types = VALUES.map(([type], index) => `v${index} ${type}`).join(", ");
  for (const table of [
    "documents (id int PRIMARY KEY, body text)",
    "wide (id int PRIMARY KEY, body text)",
    "small (id int PRIMARY KEY, note text)",
    "once (id int PRIMARY KEY, body text)",
    "maps (id int PRIMARY KEY, one map<int, int>, many frozen<list<frozen<map<int, int>>>>)",
    `typed (id int PRIMARY KEY, filler text, ${types})`,
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one schema change at a time.
    await run(`CREATE TABLE lab.${table}`);
  }
  await each(DOCUMENTS, 4, (id) =>
    run("INSERT INTO lab.documents (id, body) VALUES (?, ?)", [id, `${id}-some-text-`.padEnd(315_000, "x")]),
  );
  await each(WIDE, 1, (id) => run("INSERT INTO lab.wide (id, body) VALUES (?, ?)", [id, "x".repeat(4_000_000)]));
  await each(SMALL, 200, (id) => run("INSERT INTO lab.small (id, note) VALUES (?, ?)", [id, `note ${id}`]));
  const names = VALUES.map((_, index) => `v${index}`).join(", ");
  const literals = VALUES.map(([, literal]) => literal).join(", ");
  const filler = "x".repeat(20_000);
  await each(TYPED, 20, (id) =>
    run(`INSERT INTO lab.typed (id, filler, ${names}) VALUES (${id}, '${filler}', ${literals})`),
  );
  await run("INSERT INTO lab.once (id, body) VALUES (?, ?)", [1, "x".repeat(9_000_000)]);
  const maps = Array.from({ length: MAPS }, () => ONE_MAP);
  await each(4, 1, (id) =>
    run("INSERT INTO lab.maps (id, one, many) VALUES (?, ?, ?)", [id, ONE_MAP, id === 0 ? [ONE_MAP] : maps]),
  );
  await client.shutdown();
}

function callContext(): CallContext {
  return { deadline: Date.now() + 300_000, signal: AbortSignal.timeout(300_000), env: { get: () => undefined } };
}

function openContext(port: number): OpenContext {
  return {
    ...callContext(),
    engine: "cassandra",
    connectionId: "cassandra-1",
    connection: { host: "127.0.0.1", port, localDataCenter: "datacenter1", database: "lab" },
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: {
      readOnly: false,
      sendsStatements: false,
      allowExternalFileAccess: false,
      refuseWrites: false,
      managed: false,
      literalSeedFile: false,
    },
  };
}

/** Fails the check unless `seen` and `expected` are the same JSON. */
function same(what: string, seen: unknown, expected: unknown): void {
  const [got, wanted] = [JSON.stringify(seen), JSON.stringify(expected)];
  if (got !== wanted) throw new Error(`${what}: ${got}, not ${wanted}`);
}

/** One page of the answer's result, at most `maxRows` rows of it. */
function pageOf(answer: ExecuteAnswer, maxRows = Number.MAX_SAFE_INTEGER): Promise<Page> {
  return pumpPage(
    answer.results[0] as ResultSource,
    { maxRows, maxBytes: PAGE_MAX_BYTES, batchMaxBytes: BATCH_MAX_BYTES },
    callContext(),
  );
}

/** The message `call` failed with. */
async function failureOf(call: () => Promise<unknown>): Promise<string> {
  try {
    await call();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("the call did not fail");
}

const provider = serve(defineProvider(manifest, cassandraProviderImpl(), CASSANDRA_FUNCTIONS));

async function checks(port: number): Promise<void> {
  const { handle } = await provider.open(openContext(port));
  const execute = (statement: string, page: PageBound = EVERY_ROW): Promise<ExecuteAnswer> =>
    provider.console.execute(handle, { statement, page }, callContext());
  const oneRow = async (statement: string) => (await pageOf(await execute(statement))).rows[0];

  const atStart = process.memoryUsage.rss();
  /** The most this process grew over its start, in MiB, since the last case began. */
  let growth = 0;
  const watch = setInterval(() => {
    growth = Math.max(growth, Math.round((process.memoryUsage.rss() - atStart) / MIB));
  }, 20);

  const cases: [string, () => Promise<unknown>][] = [
    [
      "a table of 500 rows of 315 KB is read until the page is full at 32 MiB",
      async () => {
        const page = await pageOf(await execute("SELECT * FROM lab.documents", { limit: 501, offset: 0 }), 500);
        same("the page's end", page.end, "byte-limit");
        same("its close", page.sourceEnd, {});
        return `${page.rows.length} rows`;
      },
    ],
    [
      "a table of 20,000 small rows is read to its end",
      async () => {
        const page = await pageOf(await execute("SELECT * FROM lab.small"));
        same("the page's end", page.end, "done");
        same("its rows, each once", new Set(page.rows.map(([id]) => id)).size, SMALL);
        same("its row count", page.rows.length, SMALL);
        same("its close", page.sourceEnd, { rowCount: SMALL });
      },
    ],
    [
      "rows of 4 MB are read one by one",
      async () => {
        const page = await pageOf(await execute("SELECT * FROM lab.wide"));
        same("the page's end", page.end, "byte-limit");
        same("each length", new Set(page.rows.map(([, body]) => String(body).length)).size, 1);
        return `${page.rows.length} rows`;
      },
    ],
    [
      "rows of 300,000 maps show them as their text, beside a row of values",
      async () => {
        const page = await pageOf(await execute("SELECT id, one, many FROM lab.maps"));
        same("the page's end", page.end, "done");
        const text = `[${`${JSON.stringify(ONE_MAP)},`.repeat(MAPS - 1)}${JSON.stringify(ONE_MAP)}]`;
        for (const [id, ...cells] of page.rows) {
          const expected = id === 0 ? [ONE_MAP, [ONE_MAP]] : [JSON.stringify(ONE_MAP), text];
          if (JSON.stringify(cells) !== JSON.stringify(expected)) throw new Error(`the row ${id} is not as written`);
        }
        same("its close", page.sourceEnd, { rowCount: 4, warnings: [staysTextWarning(["one", "many"])] });
      },
    ],
    [
      "ten answers of large rows are read at once, and the tree beside them",
      async () => {
        const answers = await Promise.all(Array.from({ length: 10 }, () => execute("SELECT * FROM lab.wide LIMIT 5")));
        const listed = await provider.objects?.tree?.(
          handle,
          { action: "list", container: ["lab"], kind: "table" },
          callContext(),
        );
        same("the tables", listed !== undefined && "objects" in listed ? listed.objects.length : 0, 6);
        const pages: number[] = [];
        // oxlint-disable-next-line no-await-in-loop -- ten of 20 MB would be held at once otherwise, by this check.
        for (const answer of answers) pages.push((await pageOf(answer)).rows.length);
        same(
          "the pages",
          pages,
          Array.from({ length: 10 }, () => 5),
        );
      },
    ],
    [
      "a conditional write answers its rows, however long, and ran once",
      async () => {
        const refused = await pageOf(
          await execute("INSERT INTO lab.once (id, body) VALUES (1, 'other') IF NOT EXISTS"),
        );
        same("whether it was applied", refused.rows[0]?.[0], false);
        same("the row in its way", String(refused.rows[0]?.[2]).length, 9_000_000);
        // A second run would answer that the first one had changed the value.
        await execute("INSERT INTO lab.once (id, body) VALUES (2, 'before')");
        same(
          "a write that is applied",
          (await pageOf(await execute("UPDATE lab.once SET body = 'after' WHERE id = 2 IF body = 'before'"))).rows,
          [[true]],
        );
      },
    ],
    [
      "count(*) of the table of large rows",
      async () => {
        const started = performance.now();
        same("the count", await oneRow("SELECT count(*) FROM lab.documents"), [String(DOCUMENTS)]);
        const took = Math.round(performance.now() - started);
        await oneRow("SELECT count(*) FROM lab.small");
        return `${took} ms, and ${Math.round(performance.now() - started) - took} ms of the small ones`;
      },
    ],
    [
      "the largest text of a table and of its groups, for which the server reads the table a second time as fast",
      async () => {
        await execute(`INSERT INTO lab.small (id, note) VALUES (${SMALL + 1}, '${"z".repeat(5_000_000)}')`);
        const started = performance.now();
        const [count, largest] = (await oneRow("SELECT count(*), max(note) FROM lab.small")) ?? [];
        const took = Math.round(performance.now() - started);
        same("the count", count, String(SMALL + 1));
        same("the largest text", String(largest).length, 5_000_000);
        await execute(`DELETE FROM lab.small WHERE id = ${SMALL + 1}`);
        const groups = await pageOf(await execute("SELECT id, max(body) FROM lab.documents GROUP BY id LIMIT 60"));
        same("the groups", new Set(groups.rows.map(([id]) => id)).size, 60);
        return `${took} ms for ${SMALL + 1} rows`;
      },
    ],
    [
      "a value of every type is the same in a small and in a large result",
      async () => {
        const names = VALUES.map((_, index) => `v${index}`).join(", ");
        const expected = VALUES.map(([, , value]) => value);
        same("the small result", await oneRow(`SELECT ${names} FROM lab.typed WHERE id = 7`), expected);
        const page = await pageOf(await execute(`SELECT ${names}, filler FROM lab.typed`));
        same("the large result's rows", page.rows.length, TYPED);
        for (const row of page.rows) same("a row of the large result", row.slice(0, -1), expected);
      },
    ],
    [
      "no statement that writes stands behind one that may be sent twice",
      async () => {
        for (const reading of ["SELECT id FROM lab.once", "LIST ROLES", "DESCRIBE KEYSPACES", "DESC KEYSPACES"]) {
          for (const joined of ["; ", " "]) {
            // oxlint-disable-next-line no-await-in-loop -- one statement after the other.
            const refused = await failureOf(() => execute(`${reading}${joined}INSERT INTO lab.once (id) VALUES (3)`));
            if (!refused.includes("mismatched input 'INSERT' expecting EOF")) throw new Error(`${reading}: ${refused}`);
          }
        }
        same("the rows", await oneRow("SELECT count(*) FROM lab.once"), ["2"]);
      },
    ],
  ];
  try {
    for (const [name, run] of cases) {
      const started = performance.now();
      growth = 0;
      // oxlint-disable-next-line no-await-in-loop -- one case at a time, so the next one shows what it left.
      const said = await run();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      same(`${name}: the next statement`, await oneRow("SELECT note FROM lab.small WHERE id = 7"), ["note 7"]);
      const took = Math.round(performance.now() - started);
      console.log(`ok ${name}${said === undefined ? "" : ` (${said})`}, in ${took} ms, grown by ${growth} MiB`);
      if (growth > GROWTH_MAX_MIB) throw new Error(`${name}: the process grew by over ${GROWTH_MAX_MIB} MiB`);
    }
  } catch (error) {
    // Told before the session closes, whose own failure would else be the one that is told.
    console.error(error);
    throw error;
  } finally {
    clearInterval(watch);
    await provider.close(handle, callContext());
  }
}

async function main(): Promise<void> {
  try {
    const port = startCassandra();
    console.log(`Cassandra container ${CONTAINER} started on 127.0.0.1:${port}`);
    await loaded(port);
    await checks(port);
    console.log("PASS live Cassandra large-result check");
  } catch (error) {
    console.error("FAIL live Cassandra large-result check");
    console.error(error);
    console.error(`The last lines of the server's log:\n${serverLog()}`);
    // exitCode, not process.exit(1): exit would skip the finally below and leave the container running.
    process.exitCode = 1;
  } finally {
    try {
      docker(["rm", "-f", "-v", CONTAINER]);
    } catch {
      // Container may not exist or may already have been removed.
    }
  }
}

await main();
