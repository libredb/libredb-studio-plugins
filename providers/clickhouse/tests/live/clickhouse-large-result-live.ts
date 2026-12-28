/**
 * Live ClickHouse check: a result of a million rows is read as Studio asks for it, and nothing of its statement is left
 * on the server once Studio has what it wants.
 *
 * The listener of tests/integration/rows-as-asked.test.ts sends what a test writes down. This script drives the same
 * calls, the package's served record and the SDK's own pump, against a real ClickHouse, which decides itself when it
 * waits inside a write, when it looks at a KILL, how it ends an answer it cannot finish, and when it gives up on a
 * client. For each case it checks the page and what the source says as it closes, that the session then answers its
 * next statement and that the server runs none of this check's statements any more; and over all of them that the
 * process never held the result.
 *
 * It is NOT in `bun scripts/run-tests.ts`: the runner excludes `tests/live/` by name (`EXCLUDED` in
 * `scripts/runner/discover.ts`).
 * CI runs it in the "ClickHouse live checks" job of .github/workflows/live-checks.yml, under Bun and then under Node
 * through `bun build --target=node`, there with an old space of 256 MiB, which a million rows held at once do not fit.
 * It needs Docker and nothing else, from providers/clickhouse:
 *
 *   bun run live:large-result
 *
 * The container publishes on a loopback port Docker picks, runs under `--memory 2g`, and its name carries a per-run
 * suffix. `LIBREDB_LIVE_CLICKHOUSE_CONTAINER_PREFIX` replaces the name's prefix for a local run. The password is drawn
 * for each run.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import type { LookupFunction } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import {
  BATCH_MAX_BYTES,
  type CallContext,
  type ExecuteAnswer,
  type ExecuteRequest,
  type Page,
  PAGE_MAX_BYTES,
  pumpPage,
  type ResultSource,
} from "@libredb/provider-sdk/calls";
import { serve } from "@libredb/provider-sdk/testing";
import { openHttpTransport } from "../../src/http-transport";
import record from "../../src/index";
import { OWN_FORMAT_TOO_LARGE, positionalRows, ROW_TOO_LARGE } from "../../src/results";
import { must } from "./live-support";

const IMAGE = "clickhouse/clickhouse-server:26.7.1.1315";
const CONTAINER = `${process.env.LIBREDB_LIVE_CLICKHOUSE_CONTAINER_PREFIX ?? "libredb-live-large-result-ch"}-${randomBytes(4).toString("hex")}`;
const USER = "libredb";
/** A user that may write into `ids` and stop nothing, not even its own statement. */
const WRITER = "writer";
const secret = `ch-${randomBytes(12).toString("hex")}`;

const ROWS = 3_000_000;
const MILLION = 1_000_000;
/** The rows of `orders`: about 165 bytes of JSON each. */
const SEED = [
  `CREATE TABLE orders ENGINE = MergeTree ORDER BY id AS SELECT number AS id, concat('customer-', toString(number % 50000)) AS customer, concat('customer', toString(number % 50000), '@example.test') AS email, toDecimal64(number % 100000, 2) AS total, toDateTime('2026-01-01 00:00:00') + number AS created, repeat('n', 70) AS note FROM numbers(${ROWS})`,
  "CREATE TABLE copied AS orders",
  "CREATE TABLE ids (id UInt64) ENGINE = MergeTree ORDER BY id",
  `CREATE USER ${WRITER} IDENTIFIED BY '${secret}'`,
  `GRANT INSERT ON default.ids TO ${WRITER}`,
  `GRANT SELECT ON system.numbers TO ${WRITER}`,
];
/** SQL of a text of `mb` million bytes, which `repeat` alone does not make. */
const LARGE_VALUE = (mb: number) => `arrayStringConcat(arrayMap(x -> repeat('x', 1000000), range(${mb})))`;
/** Rows at once, and then one that takes the server hours to compute. */
const NEVER_ENDING =
  "SELECT number AS id, repeat('x', 300) AS body FROM numbers(3000) UNION ALL SELECT max(sipHash64(number)), '' FROM numbers(1000000000000)";
/** A statement that takes the server hours to compute, and answers nothing before that. */
const COMPUTING = "SELECT max(sipHash64(number)) FROM numbers(1000000000000)";
/** Writes of 2,000 rows that take the server two seconds each. */
const SLOW_WRITES = [
  "INSERT INTO ids SELECT number + sleepEachRow(0.001) FROM system.numbers LIMIT 2000",
  "WITH 0.001 AS pause INSERT INTO ids SELECT number + sleepEachRow(pause) FROM system.numbers LIMIT 2000",
];
/** Rows without an end, so that an answer read to nobody never frees its socket. */
const ENDLESS = "SELECT number, repeat('x', 200) FROM numbers(1000000000000)";
/** The most this process may grow over its start: a page of 32 MiB twice over, and what the runtime takes beside it. */
const GROWTH_MAX_MIB = 500;
/** How long an answer waits in the case of the server's own patience, which is 30 s. */
const PAST_PATIENCE_MS = 33_000;

/** One value of every family of types, under the settings each needs. */
const EVERY_TYPE = `SELECT toUInt8(255), toInt64(-9223372036854775808), toUInt64(18446744073709551615), toUInt256(1) * 7,
  toFloat32(1.5), inf, -inf, nan, toFloat64(0.1), toDecimal128('12345678901234567890.123456789', 9), true,
  'a/b "c" \\\\ \\n çığ 日本 𝄞', toFixedString('ab', 4), unhex('ff00fe'), toDate('2026-12-28'), toDate32('1950-01-01'),
  toDateTime('2026-12-28 10:00:00', 'UTC'), toDateTime64('2026-12-28 10:00:00.123456', 6, 'UTC'), generateUUIDv4(1) = generateUUIDv4(1),
  toUUID('61f0c404-5cb3-11e7-907b-a6006ad3dba0'), toIPv4('10.0.0.1'), toIPv6('::1'),
  CAST('x', 'Enum8(\\'x\\' = 1)'), CAST(NULL, 'Nullable(Float64)'), CAST('inf', 'Nullable(Float64)'), toLowCardinality('inf'),
  [1.5, inf], [[nan]], map('a', inf, 'b', 2.), (1, 'inf', -inf), CAST((1, nan), 'Tuple(a UInt8, b Float64)'),
  CAST([(1, 'x')], 'Nested(a UInt8, b String)'), CAST('{"a": {"b": 1}}', 'JSON'), CAST(1, 'Variant(UInt8, String)'),
  CAST('d', 'Dynamic'), toIntervalDay(3), (1., 2.)::Point, CAST(NULL, 'Nullable(Nothing)') FROM numbers(2)`;

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** Collects what nothing holds any more, on both runtimes and without a flag of the command line. */
function collectGarbage(): void {
  if (process.versions.bun !== undefined) {
    Bun.gc(true);
    return;
  }
  setFlagsFromString("--expose-gc");
  (runInNewContext("gc") as () => void)();
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The host port Docker published for the container's 8123, from `docker port`'s `127.0.0.1:49153`. */
function publishedPort(): number {
  const binding = docker(["port", CONTAINER, "8123/tcp"]).trim().split("\n")[0] ?? "";
  const port = Number(binding.slice(binding.lastIndexOf(":") + 1));
  if (!Number.isInteger(port) || port <= 0) throw new Error(`Docker published no port for ${CONTAINER}: "${binding}"`);
  return port;
}

/** One statement through clickhouse-client inside the container, answering its tab-separated output. */
function client(sql: string): string {
  return docker(["exec", CONTAINER, "clickhouse-client", "--user", USER, "--password", secret, "-q", sql]).trim();
}

async function startClickHouse(): Promise<number> {
  // The user may make another one, which has fewer rights.
  const environment = [
    `CLICKHOUSE_USER=${USER}`,
    `CLICKHOUSE_PASSWORD=${secret}`,
    "CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1",
  ];
  docker([
    ...["run", "-d", "--rm", "--name", CONTAINER, "--memory", "2g", "--cpus", "1"],
    ...["--ulimit", "nofile=262144:262144"],
    ...environment.flatMap((variable) => ["-e", variable]),
    ...["-p", "127.0.0.1::8123", IMAGE],
  ]);
  const port = publishedPort();
  let lastError: unknown;
  for (let i = 0; i < 60; i++) {
    try {
      // The image starts a server for its setup first and restarts it: only the second one listens on every address.
      docker([
        "exec",
        CONTAINER,
        "wget",
        "-q",
        "--spider",
        `http://${docker(["exec", CONTAINER, "hostname", "-i"]).trim()}:8123/ping`,
      ]);
      client("SELECT 1");
      break;
    } catch (error) {
      lastError = error;
      // oxlint-disable-next-line no-await-in-loop -- the server is polled until it answers.
      await sleep(1000);
    }
    if (i === 59) throw new Error(`the ClickHouse container did not answer: ${lastError}`);
  }
  for (const statement of SEED) client(statement);
  return port;
}

const lookup = dnsLookup as unknown as LookupFunction;

function callContext(signal: AbortSignal = AbortSignal.timeout(120_000)): CallContext {
  return {
    deadline: Date.now() + 120_000,
    signal,
    env: { get: () => undefined },
    socketEgress: { lookup: () => lookup },
  };
}

/** Fails the check unless `seen` and `expected` are the same JSON. */
function same(what: string, seen: unknown, expected: unknown): void {
  const [got, wanted] = [JSON.stringify(seen), JSON.stringify(expected)];
  must(got === wanted, `${what}: ${got}, not ${wanted}`);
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
async function failureOf(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("the call did not fail");
}

async function checks(port: number): Promise<void> {
  const provider = serve(record);
  const openSession = (user = USER) =>
    provider.open({
      ...callContext(),
      engine: "clickhouse",
      connectionId: "live-large-result",
      connection: { host: "127.0.0.1", port, user, password: secret, database: "default" },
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
    });
  const { handle } = await openSession();
  const execute = (statement: string, extra: Partial<ExecuteRequest> = {}, ctx = callContext()) =>
    provider.console.execute(handle, { statement, page: { unlimited: true }, ...extra }, ctx);
  const cancel = async (runId: string) => provider.console.cancel?.(handle, { runId }, callContext());
  /** Waits until the server runs as many of this check's statements as `count`. */
  const running = async (count: number): Promise<void> => {
    const seen = () => client("SELECT count() FROM system.processes WHERE query NOT LIKE '%system.processes%'");
    for (const since = performance.now(); seen() !== String(count);) {
      must(performance.now() - since < 10_000, `the server does not run ${count} statements`);
      // oxlint-disable-next-line no-await-in-loop -- the server is asked again until it runs them.
      await sleep(50);
    }
  };
  /** Fails unless the server runs none of this session's statements within `seconds`. */
  const nothingRuns = async (seconds = 1): Promise<void> => {
    const since = performance.now();
    while (client("SELECT count() FROM system.processes WHERE query NOT LIKE '%system.processes%'") !== "0") {
      must(performance.now() - since < seconds * 1000, `the server still runs a statement after ${seconds} s`);
      // oxlint-disable-next-line no-await-in-loop -- the server is asked again until it has ended it.
      await sleep(50);
    }
  };

  await pageOf(await execute("SELECT 1"));
  const atStart = process.memoryUsage.rss();
  /** The most this process grew over its start, in MiB, since the last case began. */
  let growth = 0;
  const watch = setInterval(() => {
    growth = Math.max(growth, Math.round((process.memoryUsage.rss() - atStart) / 1_048_576));
  }, 20);

  const page = (statement: string, maxRows: number | undefined, end: string) => async () => {
    const read = await pageOf(await execute(statement), maxRows);
    same("the page's end", read.end, end);
    same("its close", read.sourceEnd, {});
    same("its last row", read.rows.at(-1)?.[0], String(read.rows.length - 1));
    return `${read.rows.length} rows`;
  };
  const ordered = (limit = "") => `SELECT * FROM orders ORDER BY id${limit}`;

  const cases: [string, () => Promise<string | void>][] = [
    ["500 rows of a million", page(ordered(` LIMIT ${MILLION}`), 500, "row-limit")],
    ["a page of 32 MiB of a million rows", page(ordered(` LIMIT ${MILLION}`), undefined, "byte-limit")],
    ["500 rows of three million without a limit", page(ordered(), 500, "row-limit")],
    [
      "every row of a million, read to the end, and their count",
      async () => {
        const source = (await execute(`SELECT id, note FROM orders LIMIT ${MILLION}`)).results[0] as ResultSource;
        let rows = 0;
        for (let done = false; !done;) {
          // oxlint-disable-next-line no-await-in-loop -- one batch at a time, as the host pulls.
          const batch = await source.next({ maxRows: 10_000, maxBytes: BATCH_MAX_BYTES, measure: () => 100 });
          rows += batch.rows.length;
          done = batch.done;
        }
        same("the rows", rows, MILLION);
        same("the close", await source.close(), { rowCount: MILLION });
      },
    ],
    [
      "a page of a statement that still computes its next row ends it",
      async () => same("the rows", (await pageOf(await execute(NEVER_ENDING), 10)).rows.length, 10),
    ],
    [
      "a page of a sort and of a join",
      async () => {
        for (const statement of [
          "SELECT number, repeat('x', 200) FROM numbers(3000000) ORDER BY sipHash64(number)",
          "SELECT a.id, b.note FROM orders a JOIN orders b ON a.id = b.id",
        ]) {
          // oxlint-disable-next-line no-await-in-loop -- one after the other, so each is looked for on the server.
          same("the rows", (await pageOf(await execute(statement), 10)).rows.length, 10);
          // oxlint-disable-next-line no-await-in-loop -- as above.
          await nothingRuns();
        }
      },
    ],
    [
      "a row of 30 MB is answered whole, also where its text takes two bytes a character",
      async () => {
        const read = await pageOf(await execute(`SELECT concat('ж', ${LARGE_VALUE(30)})`));
        same("its length", String(read.rows[0]?.[0]).length, 30_000_001);
      },
    ],
    [
      "a row of three columns of 10 MB is announced before it is read",
      async () => {
        const column = `concat('ж', ${LARGE_VALUE(10)})`;
        const source = (await execute(`SELECT ${column} AS a, ${column} AS b, ${column} AS c`))
          .results[0] as ResultSource;
        const pull = { maxRows: 10, maxBytes: BATCH_MAX_BYTES, measure: () => 1, readsNextRowBytes: true } as const;
        same("the first batch", await source.next(pull), { rows: [], done: false, nextRowBytes: PAGE_MAX_BYTES });
        const { rows } = await source.next(pull);
        same(
          "its lengths",
          rows[0]?.map((cell) => String(cell).length),
          [10_000_001, 10_000_001, 10_000_001],
        );
        await source.close();
      },
    ],
    [
      "a row of 40 MB is refused with what to select instead",
      async () =>
        same("the refusal", await failureOf(execute(`SELECT ${LARGE_VALUE(40)}`).then(pageOf)), ROW_TOO_LARGE),
    ],
    [
      "a refusal of many megabytes begins with what failed",
      async () => {
        const failure = await failureOf(execute(`SELECT toUInt8(${LARGE_VALUE(5)})`));
        must(failure.startsWith("Code: 6. DB::Exception: Cannot parse string 'xxx"), `it is ${failure.slice(0, 80)}`);
        same("its length", failure.length, 1024 * 1024);
      },
    ],
    [
      "an aggregation with its totals",
      async () => {
        const answer = await execute("SELECT id % 3 AS k, count() AS c FROM orders GROUP BY k WITH TOTALS ORDER BY k");
        same("its count", answer.results[0]?.rowCount, 3);
        same(
          "its rows",
          (await pageOf(answer)).rows,
          [0, 1, 2].map((k) => [k, String(MILLION)]),
        );
      },
    ],
    [
      "an error in the middle of the rows is the statement's own",
      async () => {
        const answer = await execute("SELECT number, throwIf(number = 200000, 'boom') FROM numbers(1000000)");
        const failure = await failureOf(pageOf(answer));
        must(failure.startsWith("Code: 395. DB::Exception: boom"), `the page failed with: ${failure}`);
      },
    ],
    [
      "the same told in the envelope, where the server writes its exceptions there",
      async () => {
        const settings = "SETTINGS http_write_exception_in_output_format = 1";
        const answer = await execute(
          `SELECT number, throwIf(number = 200000, 'boom') FROM numbers(1000000) ${settings}`,
        );
        const failures = [
          await failureOf(pageOf(answer)),
          await failureOf(
            execute(`SELECT throwIf(number = 2, 'boom') FROM numbers(5) ${settings}, max_block_size = 1`),
          ),
        ];
        for (const failure of failures) {
          must(/^Code: 395\. DB::Exception: boom.*\(FUNCTION_THROW_IF_VALUE_IS_NON_ZERO\)$/.test(failure), failure);
        }
      },
    ],
    [
      "an INSERT ... SELECT of a million rows states its count",
      async () => {
        const answer = await execute(`INSERT INTO copied SELECT * FROM orders LIMIT ${MILLION}`);
        same("its count", answer.results[0]?.rowCount, MILLION);
        same("the rows written", client("SELECT count() FROM copied"), String(MILLION));
      },
    ],
    [
      "a cancel while the rows wait",
      async () => {
        const source = (await execute(ordered(), { runId: "waiting" })).results[0] as ResultSource;
        await sleep(500);
        same("the cancel", await cancel("waiting"), { cancelled: true });
        const pulled = await failureOf(source.next({ maxRows: 10, maxBytes: BATCH_MAX_BYTES, measure: () => 100 }));
        must(pulled.startsWith("Code: 394."), `the pull failed with: ${pulled}`);
        await source.close();
      },
    ],
    [
      "a write that a cancel could not stop is told by its own answer",
      async () => {
        const session = (await openSession(WRITER)).handle;
        for (const [index, statement] of SLOW_WRITES.entries()) {
          const request = { statement, page: { unlimited: true }, runId: "write" } as const;
          const writing = provider.console.execute(session, request, callContext());
          // oxlint-disable-next-line no-await-in-loop -- one write after the other, over one session.
          await running(1);
          // oxlint-disable-next-line no-await-in-loop -- as above.
          same("the cancel", await provider.console.cancel?.(session, { runId: "write" }, callContext()), {
            cancelled: false,
          });
          // oxlint-disable-next-line no-await-in-loop -- as above.
          same("its count", (await writing).results[0]?.rowCount, 2000);
          same("the rows written", client("SELECT count() FROM ids"), String(2000 * (index + 1)));
        }
        await provider.close(session, callContext());
      },
    ],
    [
      "the close of a session leaves its writes to the server",
      async () => {
        const before = Number(client("SELECT count() FROM ids"));
        const session = (await openSession()).handle;
        const writing = SLOW_WRITES.map((statement) =>
          failureOf(provider.console.execute(session, { statement, page: { unlimited: true } }, callContext())),
        );
        await running(SLOW_WRITES.length);
        await provider.close(session, callContext());
        await Promise.all(writing);
        await nothingRuns(10);
        same("the rows written", Number(client("SELECT count() FROM ids")) - before, 2000 * SLOW_WRITES.length);
      },
    ],
    [
      "a run without a name is stopped by its abort, before its first rows and after",
      async () => {
        const [before, after] = [new AbortController(), new AbortController()];
        const computing = failureOf(execute(COMPUTING, {}, callContext(before.signal)));
        const source = (await execute(NEVER_ENDING, {}, callContext(after.signal))).results[0] as ResultSource;
        await running(2);
        before.abort();
        after.abort();
        await nothingRuns();
        must((await computing).includes("cancelled"), "the call does not say that it was cancelled");
        await source.close();
      },
    ],
    [
      "the close of a session ends its reads, one that computes, one that waits and one that has a name",
      async () => {
        const session = (await openSession()).handle;
        const inSession = (statement: string, extra: Partial<ExecuteRequest> = {}) =>
          provider.console.execute(session, { statement, page: { unlimited: true }, ...extra }, callContext());
        const computing = failureOf(inSession(COMPUTING));
        await inSession(NEVER_ENDING);
        await inSession(ENDLESS, { runId: "named" });
        await running(3);
        const since = performance.now();
        await provider.close(session, callContext());
        must(performance.now() - since < 1000, "the close waited for a KILL that the server did not answer");
        await nothingRuns();
        await computing;
      },
    ],
    [
      "ten answers at once, a cancel and a read of the tree beside them",
      async () => {
        const answers = Array.from({ length: 10 }, (_, index) => execute(ENDLESS, { runId: `run-${index}` }));
        // Eight hold the session's sockets, and two stand in line for one.
        await Promise.all(answers.slice(0, 8));
        same("the cancel", await cancel("run-0"), { cancelled: true });
        const tree = provider.objects?.tree?.(handle, { action: "containers" }, callContext());
        await failureOf((await answers[0]!).results[0]!.next({ maxRows: 1, maxBytes: 1, measure: () => 1 }));
        await (await answers[0]!).results[0]!.close();
        for (const answer of answers.slice(1)) {
          // oxlint-disable-next-line no-await-in-loop -- one page after the other, as each lets go of its socket.
          same("a page", (await pageOf(await answer, 10)).rows.length, 10);
        }
        must(JSON.stringify(await tree).includes("default"), "the tree does not list the database");
      },
    ],
    [
      "a FORMAT CSV of 30 MB is refused with what to do instead",
      async () =>
        same(
          "the refusal",
          await failureOf(execute("SELECT id, note FROM orders LIMIT 400000 FORMAT CSV")),
          OWN_FORMAT_TOO_LARGE,
        ),
    ],
    [
      "a value of every type is the one of an answer read whole",
      async () => {
        const transport = openHttpTransport(
          {
            host: "127.0.0.1",
            port,
            secure: false,
            identity: "127.0.0.1",
            tunnelled: false,
            user: USER,
            password: secret,
          },
          () => lookup,
        );
        try {
          const whole = await transport.query(EVERY_TYPE, { signal: AbortSignal.timeout(30_000) });
          const answer = await execute(EVERY_TYPE);
          same(
            "the types",
            answer.results[0]?.columns.map(({ type }) => type),
            Object.values(whole.columnTypes ?? {}),
          );
          const { rows } = await pageOf(answer);
          same("the values", rows, positionalRows(whole));
          return `${rows[0]?.length} columns`;
        } finally {
          transport.close();
        }
      },
    ],
    [
      "an answer that waited longer than the server does is told with its wait",
      async () => {
        const answer = await execute(ordered());
        await sleep(PAST_PATIENCE_MS);
        const failure = await failureOf(pageOf(answer));
        must(failure.includes("had waited here for 33 s"), `the page failed with: ${failure}`);
      },
    ],
  ];
  try {
    for (const [name, run] of cases) {
      // What a case left to be collected would count as the next one's.
      collectGarbage();
      const started = performance.now();
      growth = 0;
      // oxlint-disable-next-line no-await-in-loop -- one case at a time, so the next one shows what it left.
      const said = await run();
      const took = Math.round(performance.now() - started);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await nothingRuns();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      same(`${name}: the next statement`, (await pageOf(await execute("SELECT 7"))).rows, [[7]]);
      console.log(`ok ${name}${said === undefined ? "" : ` (${said})`}, in ${took} ms, grown by ${growth} MiB`);
      must(growth <= GROWTH_MAX_MIB, `${name}: the process grew by over ${GROWTH_MAX_MIB} MiB`);
    }
  } finally {
    clearInterval(watch);
    await provider.close(handle, callContext());
  }
}

async function main(): Promise<void> {
  try {
    const port = await startClickHouse();
    console.log(`ClickHouse container ${CONTAINER} started on 127.0.0.1:${port}`);
    await checks(port);
    console.log("PASS live ClickHouse large-result check");
  } catch (error) {
    console.error("FAIL live ClickHouse large-result check");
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
