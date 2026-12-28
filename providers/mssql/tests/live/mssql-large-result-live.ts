/**
 * Live SQL Server check: a result of a million rows is read as Studio asks for it, and its batch still runs to its end.
 *
 * The package's tests answer from a fake driver, which waits because it was written to. This script drives the same
 * calls, the package's served record and the SDK's own pump, through the real driver against a real SQL Server, over
 * the encrypted connection the package opens by default: whether a paused request stops the socket, so the rows wait
 * at the server and not in this process, is a fact of the driver. For each case it checks the page, what the source
 * says as it closes, and that the session then answers its next statement; and over all of them that the process never
 * held the result.
 *
 * It is NOT in `bun scripts/run-tests.ts`: the runner excludes `tests/live/` by name (`EXCLUDED` in
 * `scripts/runner/discover.ts`).
 * CI runs it in the "SQL Server live checks" job of .github/workflows/live-checks.yml, under Bun and then under Node
 * through `bun build --target=node`, there with an old space of 96 MiB, which a million rows held at once do not fit.
 * It needs Docker and nothing else, from providers/mssql:
 *
 *   bun run live:large-result
 *
 * The container publishes on a loopback port Docker picks, runs under `--memory 2g`, the least SQL Server starts in,
 * and its name carries a per-run suffix. `LIBREDB_LIVE_MSSQL_CONTAINER_PREFIX` replaces the name's prefix for a local
 * run. The password is drawn for each run.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import mssql from "mssql";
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
} from "@libredb/provider-sdk/calls";
import { serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { MSSQL_FUNCTIONS } from "../../src/overlay";
import { mssqlProviderImpl } from "../../src/provider";
import { openContext, recordingEgress } from "../helpers/open-context";

const CONTAINER = `${process.env.LIBREDB_LIVE_MSSQL_CONTAINER_PREFIX ?? "libredb-live-large-result-mssql"}-${randomBytes(4).toString("hex")}`;
/** A password in the four classes the server's policy asks for. */
const secret = `Aa1-${randomBytes(12).toString("hex")}`;

const ROWS = 1_000_000;
/** The rows of `big`: 200 MB of text, 400 MB as this process holds it. */
const SEED = `SET NOCOUNT ON; CREATE DATABASE live; ALTER DATABASE live SET RECOVERY SIMPLE;
GO
USE live; CREATE TABLE big (n int NOT NULL PRIMARY KEY, body varchar(200) NOT NULL); CREATE TABLE spent (n int NOT NULL);
INSERT INTO big WITH (TABLOCK) SELECT TOP (${ROWS}) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)), REPLICATE('x', 200)
  FROM sys.all_columns a CROSS JOIN sys.all_columns b;
INSERT INTO spent SELECT TOP (1000) n FROM big;`;
/** The most this process may grow over its start: a page of 32 MiB twice over, and what the runtime takes beside it. */
const GROWTH_MAX_MIB = 500;

function docker(args: string[], input = ""): string {
  // The password goes by the environment, never on a command line.
  const env = { ...process.env, MSSQL_SA_PASSWORD: secret, SQLCMDPASSWORD: secret };
  return execFileSync("docker", args, { encoding: "utf8", input, env, stdio: ["pipe", "pipe", "pipe"] });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The host port Docker published for the container's 1433, from `docker port`'s `127.0.0.1:49153`. */
function publishedPort(container: string): number {
  const binding = docker(["port", container, "1433/tcp"]).trim().split("\n")[0] ?? "";
  const port = Number(binding.slice(binding.lastIndexOf(":") + 1));
  if (!Number.isInteger(port) || port <= 0) throw new Error(`Docker published no port for ${container}: "${binding}"`);
  return port;
}

/** What `sql` prints through sqlcmd inside the container, without headers. */
function sqlcmd(sql: string): string {
  const tool = ["/opt/mssql-tools18/bin/sqlcmd", "-C", "-b", "-S", "127.0.0.1", "-U", "sa", "-h", "-1", "-W"];
  return docker(["exec", "-i", "-e", "SQLCMDPASSWORD", CONTAINER, ...tool], `${sql}\nGO\n`).trim();
}

async function startServer(): Promise<number> {
  const env = ["-e", "ACCEPT_EULA=Y", "-e", "MSSQL_SA_PASSWORD"];
  const limits = ["--memory", "2g", "--cpus", "1"];
  const image = "mcr.microsoft.com/mssql/server:2022-latest";
  docker(["run", "-d", "--name", CONTAINER, ...limits, ...env, "-p", "127.0.0.1::1433", image]);
  let lastError: unknown;
  for (let i = 0; i < 90; i++) {
    try {
      sqlcmd("SELECT 1");
      sqlcmd(SEED);
      return publishedPort(CONTAINER);
    } catch (err) {
      lastError = err;
      // oxlint-disable-next-line no-await-in-loop -- the server is polled until it accepts a login.
      await sleep(1000);
    }
  }
  throw new Error(`live SQL Server container did not accept the seed: ${lastError}`);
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

/** A session of the served record over at most `max` connections, with the calls the cases make. */
async function openSession(port: number, max: number) {
  const provider = serve(defineProvider(manifest, mssqlProviderImpl(), MSSQL_FUNCTIONS));
  const connection = { host: "127.0.0.1", port, user: "sa", password: secret, database: "live" };
  const pool = { min: 0, max, idleTimeout: 30_000, acquireTimeout: 10_000 };
  const { handle } = await provider.open(openContext(connection, { pool }));
  const { console: calls } = provider;
  const execute = (statement: string, request: Partial<ExecuteRequest> = {}): Promise<ExecuteAnswer> =>
    calls.execute(handle, { statement, page: { unlimited: true }, ...request }, callContext());
  const oneValue = async (statement: string) => (await pageOf(await execute(statement))).rows[0]?.[0];
  return { provider, handle, calls, execute, oneValue };
}

/** How often the session is killed under a result. Without the pause in ../../src/reading.ts about half of them ended Node. */
const KILLS = 60;
/** The rows of the result a session is killed under: few enough for its last ones to be on their way by then. */
const KILLED_ROWS = 40_000;
/** Ten rows a pull, as many as a host with a small page reads at once. */
const FEW_ROWS = { maxRows: 10, maxBytes: BATCH_MAX_BYTES, measure: encodedRowBytes };

/**
 * Kills the session under a result whose rows wait, and reads on until its end: the bytes that had come before the
 * loss are still parsed then, and the driver has no request any more for the end of its message.
 */
async function killedSessions(port: number): Promise<string> {
  let failures = 0;
  const { provider, handle, execute, oneValue } = await openSession(port, 1);
  const options = { trustServerCertificate: true };
  const admin = await new mssql.ConnectionPool({
    server: "127.0.0.1",
    port,
    user: "sa",
    password: secret,
    options,
  }).connect();
  for (let round = 0; round < KILLS; round++) {
    // oxlint-disable no-await-in-loop -- one session is killed at a time.
    const session = Number(await oneValue("SELECT @@SPID"));
    const source = (
      await execute(
        `SELECT TOP (${KILLED_ROWS}) a.name, a.object_id FROM sys.all_columns a CROSS JOIN sys.all_columns b`,
      )
    ).results[0] as ResultSource;
    await source.next(FEW_ROWS);
    await admin.request().query(`KILL ${session}`);
    let read = 10;
    let failed = false;
    try {
      for (let done = false; !done;) {
        const batch = await source.next(FEW_ROWS);
        read += batch.rows.length;
        done = batch.done;
      }
    } catch {
      failed = true;
      failures += 1;
    }
    const end = await source.close();
    // The whole answer may have been on its way before the kill; then it is all there, and it says so.
    if (!failed) same("an answer that outran the kill", [read, end], [KILLED_ROWS, { rowCount: KILLED_ROWS }]);
    same("the next statement", await oneValue("SELECT 7"), 7);
    // oxlint-enable no-await-in-loop
  }
  await admin.close();
  await provider.close(handle, callContext());
  if (failures === 0) throw new Error("no kill met a result still being read");
  return `${failures} failed, ${KILLS - failures} had been sent whole`;
}

/** The transactions the server has open for a user, but for the one that asks. */
const OPEN_TRANSACTIONS =
  "SET NOCOUNT ON; SELECT COUNT(*) FROM sys.dm_tran_session_transactions WHERE is_user_transaction = 1 AND session_id <> @@SPID";

async function checks(port: number): Promise<void> {
  const { provider, handle, calls, execute, oneValue } = await openSession(port, 2);

  const encrypted = await oneValue("SELECT encrypt_option FROM sys.dm_exec_connections WHERE session_id = @@SPID");
  console.log(`the connection's encryption: ${encrypted}`);
  const atStart = process.memoryUsage.rss();
  /** The most this process grew over its start, in MiB, since the last case began. */
  let growth = 0;
  const watch = setInterval(() => {
    growth = Math.max(growth, Math.round((process.memoryUsage.rss() - atStart) / 1_048_576));
  }, 20);

  const cases: [name: string, run: () => Promise<unknown>, growthMax?: number][] = [
    [
      "a page of a million rows is full at 32 MiB and states the batch's count",
      async () => {
        const page = await pageOf(await execute("SELECT n, body FROM big ORDER BY n"));
        same("the page's end", page.end, "byte-limit");
        same("its close", page.sourceEnd, { rowCount: ROWS });
        same("its last row", page.rows.at(-1)?.[0], page.rows.length);
        return `${page.rows.length} rows`;
      },
    ],
    [
      "the rows nobody asked for wait at the server",
      async () => {
        const answer = await execute("SELECT n, body FROM big");
        // The server goes on until the connection's buffers are full, and waits from then on. While they fill it waits
        // a few times too, for a tenth of a second at the most, so only a wait of half a second counts.
        const waiting = () =>
          sqlcmd(
            "SET NOCOUNT ON; SELECT COUNT(*) FROM sys.dm_exec_requests WHERE wait_type = 'ASYNC_NETWORK_IO' AND wait_time > 500",
          );
        // oxlint-disable-next-line no-await-in-loop -- the server is polled.
        for (const until = Date.now() + 10_000; Date.now() < until && waiting() !== "1";) await sleep(100);
        same("the batches that wait for their reader", waiting(), "1");
        same("the close", (await pageOf(answer, 10)).sourceEnd, { rowCount: ROWS });
      },
    ],
    [
      "a batch that writes after its first result has written once ten of its rows were read",
      async () => {
        const answer = await execute("SELECT n, body FROM big; DELETE FROM spent");
        const page = await pageOf(answer, 10);
        same("the page's rows", page.rows.length, 10);
        same("its close", page.sourceEnd, { rowCount: ROWS });
        same("the rows left", await oneValue("SELECT COUNT(*) FROM spent"), 0);
      },
    ],
    [
      "a cancel ends a batch whose page is full, while the rest of its hundred million rows is read to nobody",
      async () => {
        const statement = "SELECT b.n, body FROM big b CROSS JOIN (SELECT TOP (100) n FROM big) times";
        const failed = failureOf(async () => pageOf(await execute(statement, { runId: "run-1" }), 10));
        await sleep(1500);
        same("the cancel", await calls.cancel?.(handle, { runId: "run-1" }, callContext()), { cancelled: true });
        same("the page", await failed, "Query was cancelled");
      },
    ],
    [
      "a cancel ends a batch whose rows wait for a reader",
      async () => {
        const answer = await execute("SELECT n, body FROM big", { runId: "run-2" });
        same("the cancel", await calls.cancel?.(handle, { runId: "run-2" }, callContext()), { cancelled: true });
        same("the page", await failureOf(() => pageOf(answer)), "Query was cancelled");
      },
    ],
    [
      "a failure after half a million rows is the batch's own",
      async () => {
        const answer = await execute(`SELECT n, 1 / (${ROWS / 2} - n) FROM big ORDER BY n`);
        same("the page", await failureOf(() => pageOf(answer)), "Divide by zero error encountered.");
      },
    ],
    [
      "the session state after a large result of a transaction comes with its close",
      async () => {
        await calls.transaction?.(handle, { action: "begin" }, callContext());
        const answer = await execute("SELECT n, body FROM big", { transaction: true });
        const page = await pageOf(answer, 10);
        same("the close", page.sourceEnd, { rowCount: ROWS, sessionState: answer.sessionState });
        const next = await pageOf(await execute("SELECT @@TRANCOUNT", { transaction: true }));
        same("the open transactions", next.rows, [[1]]);
        await calls.transaction?.(handle, { action: "rollback" }, callContext());
      },
    ],
    ...(["commit", "rollback"] as const).map((action): [string, () => Promise<unknown>] => [
      `a ${action} waits for a large result of its transaction, and ends the transaction`,
      async () => {
        await calls.transaction?.(handle, { action: "begin" }, callContext());
        const answer = await execute("SELECT n, body FROM big", { transaction: true });
        const ended = calls.transaction?.(handle, { action }, callContext());
        await pageOf(answer, 10);
        same("the state after it", await ended, { sessionState: "not-in-transaction" });
        same("the open transactions", sqlcmd(OPEN_TRANSACTIONS), "0");
      },
    ]),
    [
      "the end of a session cancels a large result of its transaction, and rolls the transaction back",
      async () => {
        const other = await openSession(port, 1);
        await other.calls.transaction?.(other.handle, { action: "begin" }, callContext());
        const answer = await other.execute("INSERT INTO spent VALUES (0); SELECT n, body FROM big", {
          transaction: true,
        });
        await other.provider.close(other.handle, callContext());
        same("the page", await failureOf(() => pageOf(answer)), "Query was cancelled");
        same("the open transactions", sqlcmd(OPEN_TRANSACTIONS), "0");
        same("the rows it wrote", await oneValue("SELECT COUNT(*) FROM spent WHERE n = 0"), 0);
      },
    ],
    [
      "a batch that ends its transaction itself keeps its connection until its large result ended",
      async () => {
        const other = await openSession(port, 1);
        await other.calls.transaction?.(other.handle, { action: "begin" }, callContext());
        const answer = await other.execute("ROLLBACK; SELECT n, body FROM big", { transaction: true });
        let answered = false;
        const next = other.oneValue("SELECT 7").then((value) => {
          answered = true;
          return value;
        });
        await sleep(500);
        same("whether the statement that waits for the connection is answered", answered, false);
        // The batch runs within `sp_executesql`, and the server fails one that leaves a transaction it did not begin.
        const failed = await failureOf(() => pageOf(answer, 10));
        if (!failed.startsWith("Transaction count after EXECUTE")) throw new Error(failed);
        same("the statement that waited for the connection", await next, 7);
        const rollback = async () => other.calls.transaction?.(other.handle, { action: "rollback" }, callContext());
        same("a rollback after it", await failureOf(rollback), "Transaction has been aborted.");
        await other.provider.close(other.handle, callContext());
      },
    ],
    [
      "a connection that read a large result is closed after it, or after the transaction open on it",
      async () => {
        const other = await openSession(port, 1);
        /** The connection the next statement runs on: the server gives a new one the session number of one that ended. */
        const connection = () =>
          other.oneValue(
            "SELECT CAST(connection_id AS varchar(36)) FROM sys.dm_exec_connections WHERE session_id = @@SPID",
          );
        const large = async (request: Partial<ExecuteRequest> = {}) =>
          pageOf(await other.execute("SELECT n, body FROM big", request), 10);
        const act = (action: "begin" | "commit") => other.calls.transaction?.(other.handle, { action }, callContext());
        /** A batch that begins or ends a transaction of its own does so, and the server fails it for that. */
        const own = async (statement: string) => {
          const failed = await failureOf(() => other.execute(statement));
          if (!failed.startsWith("Transaction count after EXECUTE")) throw new Error(failed);
        };
        const first = await connection();
        same("the connection after a small result", await connection(), first);
        await large();
        const second = await connection();
        same("whether it is the same after a large one", second === first, false);

        await own("BEGIN TRANSACTION");
        await large();
        same("the connection with a transaction of a batch's own", await connection(), second);
        await own("COMMIT");
        const third = await connection();
        same("whether it is the same once that ended", third === second, false);

        await act("begin");
        await large({ transaction: true });
        await act("commit");
        same("whether it is the same after a transaction", (await connection()) === third, false);
        await other.provider.close(other.handle, callContext());
      },
    ],
    [
      `${KILLS} sessions killed while rows wait each end in a failure the caller gets, or in every row`,
      () => killedSessions(port),
    ],
    [
      "a large first result is the answer of a batch of two",
      async () => {
        const answer = await execute("SELECT n, body FROM big; SELECT COUNT(*) FROM big");
        same("the results", answer.results.length, 1);
        same("the close", (await pageOf(answer, 10)).sourceEnd, { rowCount: ROWS, laterResults: 1 });
      },
    ],
    [
      "a small first result is answered, and the large one behind it is counted",
      async () => {
        const answer = await execute("SELECT 1; SELECT n, body FROM big");
        const page = await pageOf(answer);
        same("the page's rows", page.rows, [[1]]);
        same("the close", page.sourceEnd, { rowCount: 1, laterResults: 1 });
      },
    ],
    [
      "a value of 100 MiB is refused by name, whatever its type, and a value of 20 MiB is answered",
      async () => {
        const part = "nvarchar(max) varchar(max) varbinary(max)".split(" ");
        for (const type of part) {
          const value = `REPLICATE(CAST(${type.startsWith("varbinary") ? "0x61" : "'a'"} AS ${type}), 100 * 1024 * 1024)`;
          // oxlint-disable-next-line no-await-in-loop -- one large value at a time.
          const message = await failureOf(async () => pageOf(await execute(`SELECT ${value} AS v`)));
          if (!message.startsWith("A value of the column v is 32 MiB or larger"))
            throw new Error(`${type}: ${message}`);
        }
        const text = await oneValue("SELECT REPLICATE(CAST('a' AS varchar(max)), 20 * 1024 * 1024)");
        same("the length of the smaller one", (text as string).length, 20 * 1024 * 1024);
      },
      // Three values of 64 MiB, each in the driver's chunks, joined and decoded; the last case, since a runtime keeps
      // for a while what it took for them.
      2 * GROWTH_MAX_MIB,
    ],
  ];
  try {
    for (const [name, run, growthMax = GROWTH_MAX_MIB] of cases) {
      const started = performance.now();
      growth = 0;
      // oxlint-disable-next-line no-await-in-loop -- one case at a time, so the next one shows what it left.
      const said = await run();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      same(`${name}: the next statement`, await oneValue("SELECT 7"), 7);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const stats = await provider.monitoring?.poolStats?.(handle, callContext());
      same(`${name}: the connections still held`, stats === undefined ? undefined : stats.total - stats.idle, 0);
      const took = Math.round(performance.now() - started);
      console.log(`ok ${name}${said === undefined ? "" : ` (${said})`}, in ${took} ms, grown by ${growth} MiB`);
      if (growth > growthMax) throw new Error(`${name}: the process grew by over ${growthMax} MiB`);
    }
  } finally {
    clearInterval(watch);
  }
  // Only once every case passed: a close waits for each result still being read, and nobody reads the one that a failed
  // case left, so its failure would never be told.
  await provider.close(handle, callContext());
}

async function main(): Promise<void> {
  // What nobody can catch ends Node, which would leave the container behind; here it fails the check instead.
  process.on("uncaughtException", (error) => {
    console.error("uncaught", error);
    process.exitCode = 1;
  });
  try {
    const port = await startServer();
    console.log(`SQL Server container ${CONTAINER} started on 127.0.0.1:${port}`);
    await checks(port);
    if (process.exitCode === 1) throw new Error("an error was thrown where nobody could catch it");
    console.log("PASS live SQL Server large-result check");
  } catch (error) {
    console.error("FAIL live SQL Server large-result check");
    console.error(error);
    // exitCode, not process.exit(1): exit would skip the finally below and leave the container running.
    process.exitCode = 1;
  } finally {
    try {
      docker(["rm", "-fv", CONTAINER]);
    } catch {
      // Container may not exist or may already have been removed.
    }
  }
}

await main();
// The connection of a result that a failed case left would keep the process.
if (process.exitCode === 1) process.exit();
