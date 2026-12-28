/**
 * Live Neo4j check: a large result is read as Studio asks for it, a value too large to answer never stands in memory,
 * and the server is told to stop what nobody reads.
 *
 * The small Bolt server of tests/integration/rows-as-asked.test.ts sends what a test writes down. This script drives
 * the same calls, the package's served record and the SDK's own pump, against a real Neo4j, which decides itself how a
 * record is cut into chunks, what it does while nobody reads its socket, and when a transaction ends. For each case it
 * checks the page, what the source says as it closes, that no transaction of it is left and that the session answers
 * its next statement; and over all of them that the process never held the result.
 *
 * It is NOT in `bun scripts/run-tests.ts`: the runner excludes `tests/live/` by name (`EXCLUDED` in
 * `scripts/runner/discover.ts`).
 * CI runs it in the "Neo4j live checks" job of .github/workflows/live-checks.yml, under Bun and then under Node through
 * `bun build --target=node`, there with an old space of 256 MiB.
 * It needs Docker and nothing else, from providers/neo4j:
 *
 *   bun run live:large-result
 *
 * The container publishes on a loopback port Docker picks, runs under `--memory 1536m`, and its name carries a per-run
 * suffix. `LIBREDB_LIVE_NEO4J_CONTAINER_PREFIX` replaces the name's prefix for a local run, and `LIBREDB_LIVE_NEO4J_IMAGE`
 * the image. The password is drawn for each run.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  BATCH_MAX_BYTES,
  defineProvider,
  encodedRowBytes,
  type ExecuteAnswer,
  type Page,
  PAGE_MAX_BYTES,
  pumpPage,
  type ResultSource,
} from "@libredb/provider-sdk/calls";
import { serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { NEO4J_FUNCTIONS } from "../../src/functions";
import { neo4jProviderImpl } from "../../src/provider";
import { callContext, CLOCK, openContext } from "../helpers/served";

const IMAGE = process.env.LIBREDB_LIVE_NEO4J_IMAGE ?? "neo4j:5.26.31-community";
const CONTAINER = `${process.env.LIBREDB_LIVE_NEO4J_CONTAINER_PREFIX ?? "libredb-live-large-result-neo4j"}-${randomBytes(4).toString("hex")}`;
const secret = `neo4j-${randomBytes(12).toString("hex")}`;

const MIB = 1_048_576;
/** Cypher of a text of 900,000 bytes, bound to `t`. */
const TEXT = "WITH substring(reduce(s = 'x', i IN range(1, 20) | s + s), 0, 900000) AS t";
/** The most this process may grow over its start: a page of 32 MiB several times over, and what the runtime takes. */
const GROWTH_MAX_MIB = 500;
const CREATED = "CREATE (:Big {id: 1, body: reduce(s = 'abcde', i IN range(1, 20) | s + s)})";

function docker(args: string[], input?: string): string {
  return execFileSync("docker", args, { encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"] });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The host port Docker published for the container's 7687, from `docker port`'s `127.0.0.1:49153`. */
function publishedPort(): number {
  const binding = docker(["port", CONTAINER, "7687/tcp"]).trim().split("\n")[0] ?? "";
  const port = Number(binding.slice(binding.lastIndexOf(":") + 1));
  if (!Number.isInteger(port) || port <= 0) throw new Error(`Docker published no port for ${CONTAINER}: "${binding}"`);
  return port;
}

/** One statement through cypher-shell inside the container, which reads the password from its environment. */
function cypherShell(statement: string): string {
  return docker(
    ["exec", "-i", CONTAINER, "sh", "-c", 'cypher-shell -u neo4j -p "${NEO4J_AUTH#neo4j/}" --format plain'],
    statement,
  );
}

async function startNeo4j(): Promise<number> {
  const settings = {
    server_memory_heap_initial__size: "768m",
    server_memory_heap_max__size: "768m",
    server_memory_pagecache_size: "64m",
  };
  docker([
    "run",
    "-d",
    "--name",
    CONTAINER,
    "--memory",
    "1536m",
    "-e",
    `NEO4J_AUTH=neo4j/${secret}`,
    ...Object.entries(settings).flatMap(([name, value]) => ["-e", `NEO4J_${name}=${value}`]),
    "-p",
    "127.0.0.1::7687",
    IMAGE,
  ]);
  const port = publishedPort();
  let lastError: unknown;
  for (let i = 0; i < 90; i++) {
    try {
      cypherShell(`${CREATED};`);
      return port;
    } catch (error) {
      lastError = error;
      // oxlint-disable-next-line no-await-in-loop -- the server is polled until it accepts the seed.
      await sleep(1000);
    }
  }
  throw new Error(`the Neo4j container did not accept the seed: ${lastError}`);
}

/** Fails the check unless `seen` and `expected` are the same JSON. */
function same(what: string, seen: unknown, expected: unknown): void {
  const [got, wanted] = [JSON.stringify(seen), JSON.stringify(expected)];
  if (got !== wanted) throw new Error(`${what}: ${got?.slice(0, 2_000)}, not ${wanted?.slice(0, 2_000)}`);
}

/** The first result of an answer. */
const sourceOf = (answer: ExecuteAnswer) => answer.results[0] as ResultSource;

/** One page of the answer's result, at most `maxRows` rows of it. */
function pageOf(answer: ExecuteAnswer, maxRows = 500): Promise<Page> {
  return pumpPage(
    sourceOf(answer),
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

/** Every type family of Cypher's values, and what the grid shows of each. */
const FAMILIES: readonly (readonly [cypher: string, value: unknown])[] = [
  ["null", null],
  ["true", true],
  ["[0, -1, 127, 128, -129, 65536, 2147483648]", [0, -1, 127, 128, -129, 65536, 2147483648]],
  ["9223372036854775807", "9223372036854775807"],
  ["[1.5, 0.1, 1e300]", [1.5, 0.1, 1e300]],
  ["0.0 / 0.0", "NaN"],
  ["'m\u00fc\u4e16'", "m\u00fc\u4e16"],
  ["{a: 1, b: [true, {c: null}]}", { a: 1, b: [true, { c: null }] }],
  ["date('2024-02-29')", "2024-02-29"],
  ["localtime('10:20:30.5')", "10:20:30.500000000"],
  ["time('10:20:30+01:00')", "10:20:30+01:00"],
  ["localdatetime('2024-02-29T10:20:30')", "2024-02-29T10:20:30"],
  ["datetime('2024-02-29T10:20:30+01:00')", "2024-02-29T10:20:30+01:00"],
  ["datetime('2024-02-29T10:20:30[Europe/Istanbul]')", "2024-02-29T10:20:30+03:00[Europe/Istanbul]"],
  ["duration('P1M2DT3S')", "P1M2DT3S"],
  ["point({x: 1, y: 2})", { srid: 7203, x: 1, y: 2 }],
];

async function checks(port: number): Promise<void> {
  const provider = serve(defineProvider(manifest, neo4jProviderImpl({ now: CLOCK.now }), NEO4J_FUNCTIONS));
  const { handle } = await provider.open(
    openContext({
      connection: { host: "127.0.0.1", port, user: "neo4j", password: secret, database: "neo4j" },
    }),
  );
  const { console: calls } = provider;
  const execute = (statement: string, runId?: string): Promise<ExecuteAnswer> =>
    calls.execute(
      handle,
      { statement, page: { unlimited: true }, ...(runId === undefined ? {} : { runId }) },
      callContext(),
    );
  const oneValue = async (statement: string) => (await pageOf(await execute(statement))).rows[0]?.[0];
  /** The statements the server runs, as the active sessions panel lists them. */
  const transactions = async () => {
    const answer = await provider.monitoring?.panel?.(handle, { panel: "activeSessions", limit: 100 }, callContext());
    const { activeSessions } = answer as { activeSessions: readonly { query: string }[] };
    return activeSessions.map(({ query }) => query).filter((query) => !query.startsWith("SHOW TRANSACTIONS")).length;
  };
  /** Fails unless the server has ended every other transaction within two seconds. */
  const ended = async (what: string) => {
    let left = await transactions();
    for (let i = 0; i < 20 && left > 0; i++) {
      // oxlint-disable-next-line no-await-in-loop -- the server is polled until it ended them.
      await sleep(100);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      left = await transactions();
    }
    same(`${what}: the transactions left`, left, 0);
  };

  await oneValue("RETURN 1");
  const atStart = process.memoryUsage.rss();
  /** The most this process grew over its start, in MiB, since the last case began. */
  let growth = 0;
  const watch = setInterval(() => {
    growth = Math.max(growth, Math.round((process.memoryUsage.rss() - atStart) / MIB));
  }, 20);
  const tooLarge = (size: number) => `<value too large: more than ${size} bytes>`;

  const cases: [string, () => Promise<unknown>][] = [
    [
      "a value of every type is what the grid shows of it, beside a large one too",
      async () => {
        const values = FAMILIES.map(([cypher], index) => `${cypher} AS v${index}`).join(", ");
        const expected = FAMILIES.map(([, value]) => value);
        same("the row", (await pageOf(await execute(`RETURN ${values}`))).rows[0], expected);
        // Past the size from which a record is scanned.
        const large = await pageOf(await execute(`${TEXT} RETURN size(t) AS n, t, ${values}`));
        same("the row beside a text", large.rows[0]?.slice(2), expected);
      },
    ],
    [
      "a list of 20,000,000 numbers is its size",
      async () => {
        const page = await pageOf(await execute("RETURN range(1, 20000000) AS l"));
        // The digits of 1 to 20,000,000, the commas between them and two brackets, less one.
        same("the row", page.rows, [[tooLarge(148_888_897 + 19_999_999 + 2 - 1)]]);
      },
    ],
    [
      "a list of 100,000 numbers is whole",
      async () => same("the list", ((await oneValue("RETURN range(1, 100000) AS l")) as unknown[]).length, 100_000),
    ],
    [
      "of 500 texts of 900 KB a page of 32 MiB is read, and the rest is not",
      async () => {
        const page = await pageOf(await execute(`${TEXT} UNWIND range(1, 500) AS i RETURN i, t`));
        same("the page's end", page.end, "byte-limit");
        same("its rows", page.rows.length, Math.floor(PAGE_MAX_BYTES / 900_010));
        same("its close", page.sourceEnd, {});
        return `${page.rows.length} rows`;
      },
    ],
    [
      "all 500 of them are read a batch at a time, with their count at the close",
      async () => {
        const source = sourceOf(await execute(`${TEXT} UNWIND range(1, 500) AS i RETURN i, t`));
        let rows = 0;
        for (let done = false; !done;) {
          // oxlint-disable-next-line no-await-in-loop -- each batch follows the one before.
          const batch = await source.next({
            maxRows: 500,
            maxBytes: BATCH_MAX_BYTES,
            measure: (row) => JSON.stringify(row).length,
          });
          rows += batch.rows.length;
          ({ done } = batch);
        }
        same("the rows", rows, 500);
        same("the close", await source.close(), { rowCount: 500 });
      },
    ],
    [
      "of 1,000,000 small rows the bound's 500 are answered",
      async () => {
        const answer = await execute("UNWIND range(1, 1000000) AS i RETURN i");
        same("the bound", answer.boundApplied, true);
        same("the rows", (await pageOf(answer, 1_000)).rows.length, 500);
      },
    ],
    [
      "of a row of 100 texts of 900 KB the first are whole and the others their size",
      async () => {
        const cells = Array.from({ length: 100 }, (_, index) => `t AS c${index}`).join(", ");
        const page = await pageOf(await execute(`${TEXT} RETURN ${cells}`));
        const row = page.rows[0] as string[];
        const whole = row.filter((cell) => cell.length === 900_000).length;
        same("the whole texts", whole, 37);
        same("the others", new Set(row.slice(whole)).size, 1);
        same("an other", row.at(-1), tooLarge(900_001));
      },
    ],
    [
      "a row of 30 MB is told before it is read, also where its texts take two bytes a character",
      async () => {
        const cells = Array.from({ length: 33 }, (_, index) => `x AS c${index}`).join(", ");
        const limit = {
          maxRows: 500,
          maxBytes: BATCH_MAX_BYTES,
          measure: encodedRowBytes,
          readsNextRowBytes: true,
        } as const;
        for (const first of ["a", "\u0436"]) {
          // oxlint-disable-next-line no-await-in-loop -- one row in memory at a time.
          const source = sourceOf(await execute(`${TEXT} WITH '${first}' + t AS x RETURN ${cells}`));
          const told = { rows: [], done: false, nextRowBytes: PAGE_MAX_BYTES };
          // oxlint-disable-next-line no-await-in-loop -- as above.
          same("the size told", await source.next(limit), told);
          // oxlint-disable-next-line no-await-in-loop -- as above.
          const row = (await source.next(limit)).rows[0] as string[];
          same("the row", [row.length, new Set(row).size, row[0]?.length], [33, 1, 900_001]);
          // oxlint-disable-next-line no-await-in-loop -- as above.
          await source.close();
        }
      },
    ],
    [
      "a node with a property of 5 MiB is its size",
      async () => {
        const value = String(await oneValue("MATCH (n:Big) RETURN n"));
        same("the value", /^<value too large: more than 5242[89]\d\d bytes>$/.test(value), true);
      },
    ],
    [
      "a cancel ends a run whose rows wait",
      async () => {
        const answer = await execute(`${TEXT} UNWIND range(1, 500) AS i RETURN i, t`, "run-1");
        await sleep(500);
        same("the cancel", await calls.cancel?.(handle, { runId: "run-1" }, callContext()), { cancelled: true });
        same("the page", await failureOf(() => pageOf(answer)), "The query was cancelled.");
      },
    ],
    [
      "a failure after 30 rows of 900 KB is the statement's own",
      async () => {
        const answer = await execute(`${TEXT} UNWIND range(1, 500) AS i RETURN i, t, 1 / (31 - i) AS d`);
        same("the page", await failureOf(() => pageOf(answer)), "/ by zero");
      },
    ],
    [
      "while ten results wait the tree is read",
      async () => {
        const answers = await Promise.all(
          Array.from({ length: 10 }, () => execute(`${TEXT} UNWIND range(1, 500) AS i RETURN i, t`)),
        );
        const tree = await provider.objects?.tree?.(
          handle,
          { action: "list", container: ["neo4j"], kind: "label" },
          callContext(),
        );
        same("the tree", tree !== undefined && "objects" in tree && tree.objects.length, 1);
        const pages = await Promise.all(answers.map((answer) => pageOf(answer, 2)));
        same(
          "the pages",
          pages.map(({ rows }) => rows.length),
          Array.from({ length: 10 }, () => 2),
        );
      },
    ],
  ];
  try {
    for (const [name, run] of cases) {
      const started = performance.now();
      growth = 0;
      // oxlint-disable-next-line no-await-in-loop -- one case at a time, so the next one shows what it left.
      const said = await run();
      const took = Math.round(performance.now() - started);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await ended(name);
      console.log(`ok ${name}${said === undefined ? "" : ` (${said})`}, in ${took} ms, grown by ${growth} MiB`);
      if (growth > GROWTH_MAX_MIB) throw new Error(`${name}: the process grew by over ${GROWTH_MAX_MIB} MiB`);
    }
  } finally {
    clearInterval(watch);
  }
  // Only once every case passed, so that a case's failure is told and never waits for a close.
  await provider.close(handle, callContext());
}

async function main(): Promise<void> {
  try {
    const port = await startNeo4j();
    console.log(`Neo4j container ${CONTAINER} started on 127.0.0.1:${port}`);
    await checks(port);
    console.log("PASS live Neo4j large-result check");
  } catch (error) {
    console.error("FAIL live Neo4j large-result check");
    console.error(error);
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
