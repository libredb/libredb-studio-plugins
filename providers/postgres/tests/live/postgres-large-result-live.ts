/**
 * Live PostgreSQL check: a result of a million rows is read as Studio asks for it, and its statement still runs to its
 * end.
 *
 * The wire server of tests/integration/rows-as-asked.test.ts sends what a test writes down. This script drives the same
 * calls, the package's served record and the SDK's own pump, against a real PostgreSQL, whose backend waits inside its
 * write to a socket nobody reads, and which decides itself when an error, a notice or the end of a transaction is sent.
 * For each case it checks the page, what the source says as it closes, and that the session then answers its next
 * statement; and over all of them that the process never held the result.
 *
 * It is NOT in `bun scripts/run-tests.ts`: the runner excludes `tests/live/` by name (`EXCLUDED` in
 * `scripts/runner/discover.ts`).
 * CI runs it in the "PostgreSQL live checks" job of .github/workflows/live-checks.yml, under Bun and then under Node
 * through `bun build --target=node`, there with an old space of 96 MiB, which a million rows held at once do not fit.
 * It needs Docker and nothing else, from providers/postgres:
 *
 *   bun run live:large-result
 *
 * The container publishes on a loopback port Docker picks, runs under `--memory 1g`, and its name carries a per-run
 * suffix, as in ./postgres-held-session-live.ts. `LIBREDB_LIVE_PG_CONTAINER_PREFIX` replaces the name's prefix for a
 * local run. The password is drawn for each run.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  BATCH_MAX_BYTES,
  type CallContext,
  defineProvider,
  envReader,
  type ExecuteAnswer,
  type ExecuteRequest,
  type Page,
  PAGE_MAX_BYTES,
  pumpPage,
  type ResultSource,
  staysTextWarning,
} from "@libredb/provider-sdk/calls";
import { serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { ROW_TOO_LARGE } from "../../src/reading";
import { POSTGRES_FUNCTIONS } from "../../src/overlay";
import { postgresProviderImpl } from "../../src/provider";
import { openContext, recordingEgress } from "../helpers/open-context";

const PG_CONTAINER = `${process.env.LIBREDB_LIVE_PG_CONTAINER_PREFIX ?? "libredb-live-large-result-pg"}-${randomBytes(4).toString("hex")}`;
/** A fresh password for each run: the check starts its own container. */
function runPassword(prefix: string): string {
  return `${prefix}-${randomBytes(12).toString("hex")}`;
}
const secret = runPassword("pg");

const ROWS = 1_000_000;
/** The rows of `big`: about 220 MB of text. */
const SEED = `CREATE TABLE big AS SELECT n, repeat('x', 200) AS body FROM generate_series(1, ${ROWS}) n; CREATE TABLE spent AS SELECT n FROM generate_series(1, 1000) n;`;
const MIB = 1_048_576;
/** SQL of a text of `mib` MiB. */
const LARGE_VALUE = (mib: number) => `repeat('x', ${mib * MIB})`;
/** The most this process may grow over its start: a page of 32 MiB twice over, and what the runtime takes beside it. */
const GROWTH_MAX_MIB = 500;

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The host port Docker published for the container's 5432, from `docker port`'s `127.0.0.1:49153`. */
function publishedPort(container: string): number {
  const binding = docker(["port", container, "5432/tcp"]).trim().split("\n")[0] ?? "";
  const port = Number(binding.slice(binding.lastIndexOf(":") + 1));
  if (!Number.isInteger(port) || port <= 0) throw new Error(`Docker published no port for ${container}: "${binding}"`);
  return port;
}

/** One statement through psql inside the container, over TCP, answering its unaligned output. */
function psql(sql: string): string {
  const reached = ["-h", "127.0.0.1", "-U", "postgres", "-d", "postgres"];
  return docker(["exec", PG_CONTAINER, "psql", ...reached, "-v", "ON_ERROR_STOP=1", "-tAc", sql]).trim();
}

async function startPostgres(): Promise<number> {
  docker([
    "run",
    "-d",
    "--rm",
    "--name",
    PG_CONTAINER,
    "--memory",
    "1g",
    "-e",
    `POSTGRES_PASSWORD=${secret}`,
    "-p",
    "127.0.0.1::5432",
    "postgres:18-alpine",
  ]);
  const port = publishedPort(PG_CONTAINER);
  let lastError: unknown;
  for (let i = 0; i < 60; i++) {
    try {
      // Over TCP, where only the real server listens (see ./postgres-read-only-live.ts).
      docker(["exec", PG_CONTAINER, "pg_isready", "-q", "-h", "127.0.0.1", "-p", "5432", "-U", "postgres"]);
      psql(SEED);
      return port;
    } catch (err) {
      lastError = err;
      // oxlint-disable-next-line no-await-in-loop -- the server is polled until it accepts the seed.
      await sleep(1000);
    }
  }
  throw new Error(`live postgres container did not accept the seed: ${lastError}`);
}

function callContext(): CallContext {
  return {
    deadline: Date.now() + 60_000,
    signal: AbortSignal.timeout(60_000),
    env: envReader([], () => undefined),
    socketEgress: recordingEgress(),
  };
}

/** Fails the check unless `seen` and `expected` are the same JSON. */
function same(what: string, seen: unknown, expected: unknown): void {
  const [got, wanted] = [JSON.stringify(seen), JSON.stringify(expected)];
  if (got !== wanted) throw new Error(`${what}: ${got}, not ${wanted}`);
}

/** One page of the answer's first result, at most `maxRows` rows of it. */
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

async function checks(port: number): Promise<void> {
  const provider = serve(defineProvider(manifest, postgresProviderImpl(), POSTGRES_FUNCTIONS));
  const { handle } = await provider.open(
    openContext(
      { host: "127.0.0.1", port, user: "postgres", password: secret, database: "postgres" },
      { pool: { min: 0, max: 2, idleTimeout: 30_000, acquireTimeout: 10_000 } },
    ),
  );
  const { console: calls } = provider;
  const execute = (statement: string, request: Partial<ExecuteRequest> = {}): Promise<ExecuteAnswer> =>
    calls.execute(handle, { statement, page: { unlimited: true }, ...request }, callContext());
  const oneValue = async (statement: string) => (await pageOf(await execute(statement))).rows[0]?.[0];

  await oneValue("SELECT 1");
  const atStart = process.memoryUsage.rss();
  /** The most this process grew over its start, in MiB, since the last case began. */
  let growth = 0;
  const watch = setInterval(() => {
    growth = Math.max(growth, Math.round((process.memoryUsage.rss() - atStart) / 1_048_576));
  }, 20);

  const cases: [string, () => Promise<unknown>][] = [
    [
      "a page of a million rows is full at 32 MiB and states the statement's count",
      async () => {
        const page = await pageOf(await execute("SELECT n, body FROM big"));
        same("the page's end", page.end, "byte-limit");
        same("its close", page.sourceEnd, { rowCount: ROWS });
        same("its last row", page.rows.at(-1)?.[0], page.rows.length);
        return `${page.rows.length} rows`;
      },
    ],
    [
      "a statement that writes after its last row has written once ten of its rows were read",
      async () => {
        const page = await pageOf(
          await execute("WITH gone AS (DELETE FROM spent) SELECT n, body FROM big", { scope: "write" }),
          10,
        );
        same("the page's rows", page.rows.length, 10);
        same("the rows left", psql("SELECT count(*) FROM spent"), "0");
      },
    ],
    [
      "a cancel ends a statement whose page is full, while the rest of its hundred million rows is read to nobody",
      async () => {
        const answer = await execute("SELECT n, body FROM big, generate_series(1, 100)", { runId: "run-1" });
        const failed = failureOf(() => pageOf(answer, 10));
        await sleep(500);
        same("the cancel", await calls.cancel?.(handle, { runId: "run-1" }, callContext()), { cancelled: true });
        same("the page", await failed, "Query was cancelled");
      },
    ],
    [
      "a failure after half a million rows is the statement's own",
      async () => {
        const answer = await execute(`SELECT n, 1 / (${ROWS / 2} - n) FROM big`);
        same("the page", await failureOf(() => pageOf(answer)), "division by zero");
      },
    ],
    ...["SELECT 1 / 0", `SELECT n, 1 / (${ROWS / 2} - n) FROM big`].map((failing): [string, () => Promise<unknown>] => [
      `BEGIN; ${failing} is rolled back at the end of its scope`,
      async () => {
        await failureOf(async () => pageOf(await execute(`BEGIN; ${failing}`, { scope: "scope-1" })));
        const ended = await calls.endScope?.(handle, { scope: "scope-1" }, callContext());
        same("the end of the scope", ended, { openTransaction: "rolled-back" });
      },
    ]),
    [
      "the session state after a large result of a transaction comes with its close",
      async () => {
        await calls.transaction?.(handle, { action: "begin" }, callContext());
        const answer = await execute("SELECT n, body FROM big", { transaction: true });
        const page = await pageOf(answer, 10);
        same("the close", page.sourceEnd, { rowCount: ROWS, sessionState: answer.sessionState });
        await calls.transaction?.(handle, { action: "rollback" }, callContext());
      },
    ],
    [
      "a large first result is the answer of a text of two statements",
      async () => {
        const answer = await execute("SELECT n, body FROM big; SELECT count(*) FROM big");
        same("the results", answer.results.length, 1);
        same("the close", (await pageOf(answer, 10)).sourceEnd, { rowCount: ROWS, laterResults: 1 });
      },
    ],
    [
      "of twenty values of 30 MiB one is read, and the others are passed over",
      async () => {
        const answer = await execute(`SELECT n, ${LARGE_VALUE(30)} FROM generate_series(1, 20) n`);
        const page = await pageOf(answer, 1);
        same("the value's length", String(page.rows[0]?.[1]).length, 30 * MIB);
        same("its close", page.sourceEnd, { rowCount: 20 });
      },
    ],
    [
      "a document of five million items is the server's own text, and one of a few beside it is read",
      async () => {
        const text = `[${"{}, ".repeat(4_999_999)}{}]`;
        const page = await pageOf(
          await execute(
            `SELECT n, ('[' || repeat('{}, ', n) || '{}]')::json AS doc FROM unnest('{1,4999999}'::int[]) n`,
          ),
        );
        same("the small document", page.rows[0], [1, [{}, {}]]);
        same("whether the large one is its text", page.rows[1]?.[1] === text, true);
        same("its close", page.sourceEnd, { rowCount: 2, warnings: [staysTextWarning(["doc"])] });
      },
    ],
    [
      "a value of 100 MiB past the page is passed over, and its statement runs to its end",
      async () => {
        const answer = await execute(`SELECT CASE n WHEN 5 THEN ${LARGE_VALUE(100)} END FROM generate_series(1, 9) n`);
        const page = await pageOf(answer, 4);
        same("the page's rows", page.rows.length, 4);
        same("its close", page.sourceEnd, { rowCount: 9 });
      },
    ],
    [
      "a value of 100 MiB is refused with how to read a part of it, and its transaction goes on",
      async () => {
        await calls.transaction?.(handle, { action: "begin" }, callContext());
        const answer = await execute(`SELECT ${LARGE_VALUE(100)}`, { transaction: true });
        same("the refusal", await failureOf(() => pageOf(answer)), ROW_TOO_LARGE);
        const copy = `COPY (SELECT ${LARGE_VALUE(100)}) TO STDOUT`;
        const copied = await failureOf(() => execute(copy, { transaction: true }));
        same("what a COPY of it is told", copied.startsWith("COPY ... TO STDOUT ran, but its rows"), true);
        const next = await execute("SELECT 1", { transaction: true });
        same("the state after it", next.sessionState, "in-transaction");
        same("the statement after it", (await pageOf(next)).rows, [[1]]);
        await calls.transaction?.(handle, { action: "rollback" }, callContext());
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
      same(`${name}: the next statement`, await oneValue("SELECT 7"), 7);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const pool = await provider.monitoring?.poolStats?.(handle, callContext());
      same(`${name}: the connections still held`, pool === undefined ? undefined : pool.total - pool.idle, 0);
      const took = Math.round(performance.now() - started);
      console.log(`ok ${name}${said === undefined ? "" : ` (${said})`}, in ${took} ms, grown by ${growth} MiB`);
      if (growth > GROWTH_MAX_MIB) throw new Error(`${name}: the process grew by over ${GROWTH_MAX_MIB} MiB`);
    }
  } finally {
    clearInterval(watch);
  }
  // Only once every case passed: a close waits for each result still being read, and nobody reads the one that a failed
  // case left, so its failure would never be told.
  await provider.close(handle, callContext());
}

async function main(): Promise<void> {
  try {
    const port = await startPostgres();
    console.log(`PostgreSQL container ${PG_CONTAINER} started on 127.0.0.1:${port}`);
    await checks(port);
    console.log("PASS live PostgreSQL large-result check");
  } catch (error) {
    console.error("FAIL live PostgreSQL large-result check");
    console.error(error);
    // exitCode, not process.exit(1): exit would skip the finally below and leave the container running.
    process.exitCode = 1;
  } finally {
    try {
      docker(["rm", "-f", PG_CONTAINER]);
    } catch {
      // Container may not exist or may already have been removed.
    }
  }
}

await main();
