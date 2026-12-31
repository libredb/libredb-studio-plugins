/**
 * Live MySQL and MariaDB check: a result of a million rows is read as Studio asks for it, and its statement still runs
 * to its end.
 *
 * The wire server of tests/integration/rows-as-asked.test.ts sends what a test writes down. This script drives the same
 * calls, the package's served record and the SDK's own pump, against a real MySQL and then a real MariaDB, whose session
 * waits inside its write to a socket nobody reads, ends itself once it waited for `net_write_timeout`, and decides when
 * a KILL or an error is seen. For each case it checks the page, what the source says as it closes, and that the session
 * then answers on both of its connections; and over all of them that the process never held the result.
 *
 * It is NOT in `bun scripts/run-tests.ts`: the runner excludes `tests/live/` by name (`EXCLUDED` in
 * `scripts/runner/discover.ts`).
 * CI runs it in the "MySQL live checks" job of .github/workflows/live-checks.yml, under Bun and then under Node through
 * `bun build --target=node`, there with an old space of 96 MiB, which a million rows held at once do not fit.
 * It needs Docker and nothing else, from providers/mysql:
 *
 *   bun run live:large-result
 *
 * Each container publishes on a loopback port Docker picks, runs under `--memory 1g` and `--cpus 1`, one after the
 * other, and its name carries a per-run suffix. `LIBREDB_LIVE_MYSQL_CONTAINER_PREFIX` replaces the name's prefix for a
 * local run. The password is drawn for each run.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  BATCH_MAX_BYTES,
  type CallContext,
  defineProvider,
  encodedRowBytes,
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
import mysql from "mysql2/promise";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { ROW_TOO_LARGE } from "../../src/errors";
import { MYSQL_FUNCTIONS } from "../../src/overlay";
import { mysqlProviderImpl } from "../../src/provider";
import { openContext, recordingEgress } from "../helpers/open-context";

const IMAGES = ["mysql:8.4", "mariadb:11.8"] as const;
const PREFIX = process.env.LIBREDB_LIVE_MYSQL_CONTAINER_PREFIX ?? "libredb-live-large-result-mysql";
const DATABASE = "app";
const secret = `my-${randomBytes(12).toString("hex")}`;

const MIB = 1_048_576;
/** SQL of a text of `mib` MiB. */
const LARGE_VALUE = (mib: number) => `REPEAT('x', ${mib * MIB})`;
const ROWS = 1_000_000;
/** How long the server waits for a client that reads nothing, in seconds, before the package says otherwise. */
const SERVER_WRITE_TIMEOUT_S = 2;
/** The rows of `big`, about 220 MB of text, `spent`, and what writes or fails while rows are sent. */
const SEED = [
  "CREATE TABLE digits (d INT)",
  "INSERT INTO digits VALUES (0), (1), (2), (3), (4), (5), (6), (7), (8), (9)",
  `CREATE TABLE big AS
     SELECT 1 + a.d + 10 * b.d + 100 * c.d + 1000 * d.d + 10000 * e.d + 100000 * f.d AS n, REPEAT('x', 200) AS body
     FROM digits a, digits b, digits c, digits d, digits e, digits f`,
  "CREATE TABLE spent AS SELECT n FROM big LIMIT 1000",
  "CREATE TABLE documents (n INT PRIMARY KEY, doc JSON)",
  `INSERT INTO documents SELECT n, CONCAT('[', REPEAT('{}, ', n), '{}]')
     FROM (SELECT 1 AS n UNION ALL SELECT 1999999) AS counts`,
  "CREATE PROCEDURE spend() BEGIN SELECT n, body FROM big; DELETE FROM spent; END",
  "CREATE PROCEDURE two_results() BEGIN SELECT n, body FROM big; SELECT COUNT(*) AS n FROM big; END",
  `CREATE FUNCTION refuses_half(n INT) RETURNS INT DETERMINISTIC NO SQL
     BEGIN IF n = ${ROWS / 2} THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'no such order'; END IF; RETURN n; END`,
  `SET GLOBAL net_write_timeout = ${SERVER_WRITE_TIMEOUT_S}`,
  "SET GLOBAL max_allowed_packet = 1073741824",
];
/** The most this process may grow over its start: a page of 32 MiB twice over, and what the runtime takes beside it. */
const GROWTH_MAX_MIB = 500;
/** The most it may grow over what it had while a result waits, one row of half a megabyte read of it at a time. */
const WAITING_MAX_MIB = 60;

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The host port Docker published for the container's 3306, from `docker port`'s `127.0.0.1:49153`. */
function publishedPort(container: string): number {
  const binding = docker(["port", container, "3306/tcp"]).trim().split("\n")[0] ?? "";
  const port = Number(binding.slice(binding.lastIndexOf(":") + 1));
  if (!Number.isInteger(port) || port <= 0) throw new Error(`Docker published no port for ${container}: "${binding}"`);
  return port;
}

const address = (port: number) => ({ host: "127.0.0.1", port, user: "root", password: secret, database: DATABASE });

/** A connection of the check's own, once the server listens: the image runs its setup on a server without a port. */
async function connected(port: number): Promise<mysql.Connection> {
  let lastError: unknown;
  for (let i = 0; i < 90; i++) {
    try {
      // Over TLS, where MySQL's default sign-in needs no key of the server first.
      // oxlint-disable-next-line no-await-in-loop -- the server is polled until it accepts a connection.
      return await mysql.createConnection({ ...address(port), ssl: { rejectUnauthorized: false } });
    } catch (error) {
      lastError = error;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await sleep(1000);
    }
  }
  throw new Error(`the server did not accept a connection: ${lastError}`);
}

function start(image: string, container: string): number {
  const environment = ["MYSQL", "MARIADB"].flatMap((name) => [
    "-e",
    `${name}_ROOT_PASSWORD=${secret}`,
    "-e",
    `${name}_DATABASE=${DATABASE}`,
  ]);
  docker([
    ...["run", "-d", "--rm", "--name", container, "--memory", "1g", "--cpus", "1", ...environment],
    ...["-p", "127.0.0.1::3306", image],
  ]);
  return publishedPort(container);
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

async function checks(port: number, server: mysql.Connection): Promise<void> {
  const provider = serve(defineProvider(manifest, mysqlProviderImpl(), MYSQL_FUNCTIONS));
  const { handle } = await provider.open(
    openContext(address(port), {
      tls: { mode: "require" },
      pool: { min: 0, max: 2, idleTimeout: 30_000, acquireTimeout: 10_000 },
    }),
  );
  const { console: calls } = provider;
  const execute = (statement: string, request: Partial<ExecuteRequest> = {}): Promise<ExecuteAnswer> =>
    calls.execute(handle, { statement, page: { unlimited: true }, ...request }, callContext());
  const oneValue = async (statement: string) => (await pageOf(await execute(statement))).rows[0]?.[0];
  /** How many of the session's two connections answer at once. */
  const answering = async () =>
    new Set(await Promise.all([1, 2].map(() => oneValue("SELECT CONNECTION_ID() + SLEEP(0.1)")))).size;

  same("the connections that answer", await answering(), 2);
  const atStart = process.memoryUsage.rss();
  /** The most this process grew over its start, in MiB, since the last case began. */
  let growth = 0;
  const watch = setInterval(() => {
    growth = Math.max(growth, Math.round((process.memoryUsage.rss() - atStart) / MIB));
  }, 20);

  const cases: [string, () => Promise<unknown>][] = [
    [
      "a page of a million rows is full at 32 MiB and states the statement's count",
      async () => {
        const page = await pageOf(await execute("SELECT n, body FROM big"));
        same("the page's end", page.end, "byte-limit");
        same("its close", page.sourceEnd, { rowCount: ROWS });
        return `${page.rows.length} rows`;
      },
    ],
    [
      "a statement with values is read the same way",
      async () => {
        const page = await pageOf(await execute("SELECT n, body FROM big WHERE n > ?", { params: [1000] }), 10);
        same("its close", page.sourceEnd, { rowCount: ROWS - 1000 });
      },
    ],
    [
      "results of 1,200 to 1,500 rows, which end about where the driver is first made to wait, are whole",
      async () => {
        for (let count = 1200; count < 1500; count += 7) {
          for (const params of [[], [count]]) {
            const statement = `SELECT n, body FROM big WHERE n <= ${params.length > 0 ? "?" : count}`;
            // oxlint-disable-next-line no-await-in-loop -- one statement at a time.
            const answer = await execute(statement, { params });
            // oxlint-disable-next-line no-await-in-loop -- as above.
            const page = await pageOf(answer);
            const stated = answer.results[0]?.rowCount ?? page.sourceEnd?.rowCount;
            same(`${statement} with ${count}`, [page.rows.length, stated], [count, count]);
          }
        }
      },
    ],
    [
      "a statement that writes after its last row has written once ten of its rows were read",
      async () => {
        const page = await pageOf(await execute("CALL spend()"), 10);
        same("the page's rows", page.rows.length, 10);
        const [left] = await server.query("SELECT COUNT(*) AS n FROM spent");
        same("the rows left", left, [{ n: 0 }]);
      },
    ],
    [
      "a cancel ends a statement whose page is full, while the rest of its hundred million rows is read to nobody",
      async () => {
        const answer = await execute("SELECT n, body FROM big, digits a, digits b", { runId: "run-1" });
        const failed = failureOf(() => pageOf(answer, 10));
        await sleep(500);
        same("the cancel", await calls.cancel?.(handle, { runId: "run-1" }, callContext()), { cancelled: true });
        same("the page", await failed, "Query was cancelled");
      },
    ],
    [
      "a cancel while the rows wait is answered at once, and ends the statement as they are read on",
      async () => {
        const answer = await execute("SELECT n, body FROM big, digits a, digits b", { runId: "run-2" });
        same("the cancel", await calls.cancel?.(handle, { runId: "run-2" }, callContext()), { cancelled: true });
        same("the page", await failureOf(() => pageOf(answer)), "Query was cancelled");
      },
    ],
    [
      "a failure after half a million rows is the statement's own",
      async () => {
        const answer = await execute("SELECT refuses_half(n), body FROM big");
        same("the page", await failureOf(() => pageOf(answer, 10)), "no such order");
      },
    ],
    [
      "the session state after a large result of a transaction comes with its close",
      async () => {
        await calls.transaction?.(handle, { action: "begin" }, callContext());
        const answer = await execute("SELECT n, body FROM big", { transaction: true });
        same("the state while its rows are read", answer.sessionState, "in-transaction");
        const page = await pageOf(answer, 10);
        same("the close", page.sourceEnd, { rowCount: ROWS, sessionState: "in-transaction" });
        await calls.transaction?.(handle, { action: "rollback" }, callContext());
      },
    ],
    [
      "a large first result is the answer of a procedure of two",
      async () => {
        const answer = await execute("CALL two_results()");
        same("the results", answer.results.length, 1);
        same("the close", (await pageOf(answer, 10)).sourceEnd, { rowCount: ROWS, laterResults: 1 });
      },
    ],
    [
      "of twenty values of 30 MiB one is read, and the others are passed over",
      async () => {
        for (const params of [[], [0]]) {
          const statement = `SELECT n, ${LARGE_VALUE(30)} FROM big WHERE n > ${params.length > 0 ? "?" : 0}`;
          // oxlint-disable-next-line no-await-in-loop -- one statement at a time.
          const answer = await execute(`${statement} LIMIT 20`, { params });
          // oxlint-disable-next-line no-await-in-loop -- as above.
          const page = await pageOf(answer, 1);
          same("the value's length", String(page.rows[0]?.[1]).length, 30 * MIB);
          same("its close", page.sourceEnd, { rowCount: 20 });
        }
      },
    ],
    [
      "a document of two million items is the server's own text, and one of a few beside it is read",
      async () => {
        const text = `[${"{}, ".repeat(1_999_999)}{}]`;
        for (const params of [[], [0]]) {
          const statement = `SELECT n, doc FROM documents WHERE n > ${params.length > 0 ? "?" : 0} ORDER BY n`;
          // oxlint-disable-next-line no-await-in-loop -- one statement at a time.
          const page = await pageOf(await execute(statement, { params }));
          same("the small document", page.rows[0], [1, [{}, {}]]);
          same("whether the large one is its text", page.rows[1]?.[1] === text, true);
          same("its close", page.sourceEnd, { rowCount: 2, warnings: [staysTextWarning(["doc"])] });
        }
      },
    ],
    [
      "a value of 100 MiB past the page is passed over, and its statement runs to its end",
      async () => {
        const answer = await execute(`SELECT CASE n WHEN 5 THEN ${LARGE_VALUE(100)} END FROM big WHERE n < 10`);
        const page = await pageOf(answer, 4);
        same("the page's rows", page.rows.length, 4);
        same("its close", page.sourceEnd, { rowCount: 9 });
      },
    ],
    [
      "a value of 100 MiB is refused with how to read a part of it, and its transaction goes on",
      async () => {
        await calls.transaction?.(handle, { action: "begin" }, callContext());
        const answer = await execute(`SELECT ${LARGE_VALUE(100)} AS body`, { transaction: true });
        same("the refusal", await failureOf(() => pageOf(answer)), ROW_TOO_LARGE);
        const next = await execute("SELECT 1 AS n", { transaction: true });
        same("the state after it", next.sessionState, "in-transaction");
        same("the statement after it", (await pageOf(next)).rows, [[1]]);
        await calls.transaction?.(handle, { action: "rollback" }, callContext());
      },
    ],
    [
      "a compressed connection reads a page of a large result, one of twenty values of 30 MiB, and slowly",
      async () => {
        const { host, port: at, user, password, database } = address(port);
        const options = new URLSearchParams({ compress: "true", ssl: '{"rejectUnauthorized":false}' });
        const connectionString = `mysql://${user}:${password}@${host}:${at}/${database}?${options}`;
        const { handle: compressed } = await provider.open(openContext({ connectionString }));
        for (const [body, rows, length, count] of [
          ["body FROM big", 1000, 200, ROWS],
          [`${LARGE_VALUE(30)} FROM big LIMIT 20`, 1, 30 * MIB, 20],
        ] as const) {
          const request = { statement: `SELECT n, ${body}`, page: { unlimited: true } } as const;
          // oxlint-disable-next-line no-await-in-loop -- one statement at a time.
          const page = await pageOf(await calls.execute(compressed, request, callContext()), rows);
          same("the page", [page.rows.length, String(page.rows[0]?.[1]).length], [rows, length]);
          same("its close", page.sourceEnd, { rowCount: count });
        }
        // What waits here is a hundredth of what it is once it is inflated.
        const statement = "SELECT n, REPEAT('x', 500000) FROM big LIMIT 2000";
        const request = { statement, page: { unlimited: true } } as const;
        const source = (await calls.execute(compressed, request, callContext())).results[0] as ResultSource;
        const before = process.memoryUsage.rss();
        for (let row = 0; row < 10; row += 1) {
          // oxlint-disable-next-line no-await-in-loop -- one pull after another.
          await sleep(200);
          // oxlint-disable-next-line no-await-in-loop -- as above.
          const { rows } = await source.next({ maxRows: 1, maxBytes: PAGE_MAX_BYTES, measure: encodedRowBytes });
          same("the rows of a pull", rows.length, 1);
        }
        const grown = Math.round((process.memoryUsage.rss() - before) / MIB);
        if (grown > WAITING_MAX_MIB) throw new Error(`the process grew by ${grown} MiB while a result waited`);
        same("the close of the slow one", await source.close(), { rowCount: 2000 });
        await provider.close(compressed, callContext());
        return `${grown} MiB while it waited`;
      },
    ],
    [
      `rows that wait longer than the ${SERVER_WRITE_TIMEOUT_S} s the server gives a client that reads nothing are read on`,
      async () => {
        const answer = await execute("SELECT n, body FROM big");
        await sleep(3 * SERVER_WRITE_TIMEOUT_S * 1000);
        same("the close", (await pageOf(answer, 10)).sourceEnd, { rowCount: ROWS });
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
      same(`${name}: the connections that answer after it`, await answering(), 2);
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

async function checkImage(image: string): Promise<void> {
  const container = `${PREFIX}-${randomBytes(4).toString("hex")}`;
  try {
    const port = start(image, container);
    console.log(`${image} container ${container} started on 127.0.0.1:${port}`);
    const server = await connected(port);
    try {
      for (const statement of SEED) {
        // oxlint-disable-next-line no-await-in-loop -- each statement reads what the one before it made.
        await server.query(statement);
      }
      await checks(port, server);
    } finally {
      await server.end();
    }
    console.log(`PASS live large-result check on ${image}`);
  } catch (error) {
    console.error(`FAIL live large-result check on ${image}`);
    console.error(error);
    // exitCode, not process.exit(1): exit would skip the finally below and leave the container running.
    process.exitCode = 1;
  } finally {
    try {
      docker(["rm", "-fv", container]);
    } catch {
      // Container may not exist or may already have been removed.
    }
  }
}

for (const image of IMAGES) {
  // oxlint-disable-next-line no-await-in-loop -- one server at a time.
  await checkImage(image);
}
