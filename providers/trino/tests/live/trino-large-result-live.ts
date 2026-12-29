/**
 * Live Trino check: a result of a million rows is read as Studio asks for it, and what its close does to its statement.
 *
 * The coordinator of tests/integration/rows-as-asked.test.ts sends what a test writes down. This script drives the same
 * calls, the package's served record and the SDK's own pump, against a real one, which decides itself how large a page
 * is, how long it holds one that nobody reads and what a cancelled statement says. For each case it checks the page,
 * what the source says as it closes and what the cluster says of the statement, and that the session then answers its
 * next one; and over all of them that the process never held the result.
 *
 * It is NOT in `bun scripts/run-tests.ts`: the runner excludes `tests/live/` by name (`EXCLUDED` in
 * `scripts/runner/discover.ts`).
 * CI runs it in the "Trino live checks" job of .github/workflows/live-checks.yml, under Bun and then under Node through
 * `bun build --target=node`, there with an old space of 256 MiB, which a million rows held at once do not fit.
 * It needs Docker and nothing else, from providers/trino:
 *
 *   bun run live:large-result
 *
 * The container runs under `--memory 2g` with a Java heap of 1150 MiB, publishes on a loopback port Docker picks, and
 * its name carries a per-run suffix. `LIBREDB_LIVE_TRINO_CONTAINER_PREFIX` replaces the name's prefix for a local run.
 * The image's own catalogs are all it reads: `tpch`, which makes its rows as they are read, and `memory`.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  BATCH_MAX_BYTES,
  type CallContext,
  defineProvider,
  type ExecuteAnswer,
  type ExecuteRequest,
  type OpenContext,
  type Page,
  PAGE_MAX_BYTES,
  pumpPage,
  type ResultSource,
} from "@libredb/provider-sdk/calls";
import { serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { openHttpTransport } from "../../src/http-transport";
import { TRINO_FUNCTIONS } from "../../src/overlay";
import { trinoProviderImpl } from "../../src/provider";
import { cancelInEveryOrder } from "../helpers/cancel-orders";
import { loopbackEgress } from "../helpers/egress";
import { cancelOnHeldLink } from "../helpers/held-link";

const CONTAINER = `${process.env.LIBREDB_LIVE_TRINO_CONTAINER_PREFIX ?? "libredb-live-large-result-trino"}-${randomBytes(4).toString("hex")}`;

/** The image's own options, with a heap that fits the container. */
const JVM_CONFIG = `-server
-Xmx1150m
-XX:+UseG1GC
-XX:G1HeapRegionSize=16M
-XX:+ExplicitGCInvokesConcurrent
-XX:+ExitOnOutOfMemoryError
-XX:-OmitStackTraceInFastThrow
-XX:ReservedCodeCacheSize=192M
-Djdk.attach.allowAttachSelf=true
-Djdk.nio.maxCachedBufferSize=2000000
-Dfile.encoding=UTF-8
-XX:+EnableDynamicAgentLoading
`;

const ORDERS = "SELECT * FROM tpch.sf1.orders LIMIT 1000000";
/** The rows of `tpch.sf1.lineitem`: about 900 MB of a client's pages. */
const LINEITEM_ROWS = 6_001_215;
const MIB = 1_048_576;
/** SQL of a text of `mib` MiB and one character outside Latin-1. */
const LARGE_VALUE = (mib: number) => `rpad('\u0131', ${mib * MIB}, 'x')`;
/** The most this process may grow over its start: a page of 32 MiB twice over, and what the runtime takes beside it. */
const GROWTH_MAX_MIB = 600;

/** One value of each family of types, and what each crosses as. */
const VALUES: readonly (readonly [string, unknown])[] = [
  ["true", true],
  ["TINYINT '-128'", -128],
  ["9223372036854775807", "9223372036854775807"],
  ["REAL '1.5'", 1.5],
  ["DOUBLE '-2.5E-7'", -2.5e-7],
  ["nan()", "NaN"],
  ["infinity()", "Infinity"],
  ["DECIMAL '12345678901234567890.123456789'", "12345678901234567890.123456789"],
  ["'\u0131\u015f\u0131k \u6f22\u5b57 \u{1f9ed} \"],[\\'", '\u0131\u015f\u0131k \u6f22\u5b57 \u{1f9ed} "],[\\'],
  ["CAST('ab' AS char(4))", "ab  "],
  ["X'00ff'", "AP8="],
  ["DATE '2026-12-28'", "2026-12-28"],
  ["TIME '01:02:03.456'", "01:02:03.456"],
  // Rounded by the server, since the client does not say that it reads more than milliseconds.
  ["TIMESTAMP '2026-12-28 01:02:03.456789'", "2026-12-28 01:02:03.457"],
  ["TIMESTAMP '2026-12-28 01:02:03.456 Europe/Istanbul'", "2026-12-28 01:02:03.456 Europe/Istanbul"],
  ["INTERVAL '3' DAY", "3 00:00:00.000"],
  ["INTERVAL '3' MONTH", "0-3"],
  ["ARRAY[9007199254740993, NULL]", ["9007199254740993", null]],
  ["MAP(ARRAY['a'], ARRAY[ARRAY[1]])", { a: [1] }],
  ["CAST(ROW(1, 'x') AS ROW(n bigint, s varchar))", [1, "x"]],
  ["JSON '{\"a\":[1]}'", '{"a":[1]}'],
  ["UUID '12151fd2-7586-11e9-8f9e-2a86e4085a59'", "12151fd2-7586-11e9-8f9e-2a86e4085a59"],
  ["IPADDRESS '10.0.0.1'", "10.0.0.1"],
  ["NULL", null],
];

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts the coordinator, and answers the host port of its 8080. It is ready later, see `opened`. */
function startTrino(): number {
  docker([
    "run",
    "-d",
    "--rm",
    "--name",
    CONTAINER,
    "--memory",
    "2g",
    "--cpus",
    "1",
    "-p",
    "127.0.0.1::8080",
    "--entrypoint",
    "sh",
    "trinodb/trino:476",
    "-c",
    `printf '%s' '${JVM_CONFIG}' > /etc/trino/jvm.config && exec /usr/lib/trino/bin/run-trino`,
  ]);
  const binding = docker(["port", CONTAINER, "8080/tcp"]).trim().split("\n")[0] ?? "";
  const port = Number(binding.slice(binding.lastIndexOf(":") + 1));
  if (!Number.isInteger(port) || port <= 0) throw new Error(`Docker published no port for ${CONTAINER}: "${binding}"`);
  return port;
}

function callContext(signal: AbortSignal = AbortSignal.timeout(300_000)): CallContext {
  return {
    deadline: Date.now() + 300_000,
    signal,
    env: { get: () => undefined },
    socketEgress: loopbackEgress(),
  };
}

function openContext(port: number): OpenContext {
  return {
    ...callContext(),
    engine: "trino",
    connectionId: "trino-1",
    connection: { host: "127.0.0.1", port, user: "libredb" },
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

const provider = serve(defineProvider(manifest, trinoProviderImpl(openHttpTransport), TRINO_FUNCTIONS));

/** The session, once the cluster reads a table: the coordinator answers `SELECT 1` before it has a node to read with. */
async function opened(port: number) {
  let handle: Awaited<ReturnType<typeof provider.open>>["handle"] | undefined;
  let lastError: unknown;
  for (let i = 0; i < 120; i++) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- the coordinator is polled until it answers.
      handle ??= (await provider.open(openContext(port))).handle;
      const request = { statement: ORDERS, page: { unlimited: true } } as const;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await pageOf(await provider.console.execute(handle, request, callContext()), 1000);
      return handle;
    } catch (error) {
      lastError = error;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await sleep(1000);
    }
  }
  throw new Error(`the live Trino container did not answer: ${lastError}`);
}

async function checks(port: number): Promise<void> {
  const handle = await opened(port);
  const { console: calls } = provider;
  const execute = (statement: string, request: Partial<ExecuteRequest> = {}): Promise<ExecuteAnswer> =>
    calls.execute(handle, { statement, page: { unlimited: true }, ...request }, callContext());
  const oneRow = async (statement: string) => (await pageOf(await execute(statement))).rows[0];
  /** The state and the error of the last statement that held `tag`, once it is over, for which it has `ms`. */
  const outcome = async (tag: string, ms = 5000): Promise<unknown> => {
    const until = performance.now() + ms;
    // The text is put together here, so that this statement does not find itself.
    const [head, tail] = [tag.slice(0, 2), tag.slice(2)];
    const query = `SELECT state, error_code FROM system.runtime.queries WHERE query LIKE '%' || '${head}' || '${tail}' || '%' ORDER BY created DESC LIMIT 1`;
    while (performance.now() < until) {
      // oxlint-disable-next-line no-await-in-loop -- the cluster ends a statement a moment after it was asked to.
      const row = await oneRow(query);
      if (row !== undefined && (row[0] === "FAILED" || row[0] === "FINISHED")) return row;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await sleep(100);
    }
    return `still running after ${ms} ms`;
  };

  const atStart = process.memoryUsage.rss();
  /** The most this process grew over its start, in MiB, since the last case began. */
  let growth = 0;
  const watch = setInterval(() => {
    growth = Math.max(growth, Math.round((process.memoryUsage.rss() - atStart) / MIB));
  }, 20);

  const cases: [string, () => Promise<unknown>][] = [
    [
      "a page of 500 of a million rows ends its statement on the cluster",
      async () => {
        const page = await pageOf(await execute(`${ORDERS} -- page-500`), 500);
        same("the page's rows", page.rows.length, 500);
        same("its close", page.sourceEnd, {});
        same("the statement", await outcome("page-500"), ["FAILED", "USER_CANCELED"]);
      },
    ],
    [
      "a page of a million rows is full at 32 MiB",
      async () => {
        const page = await pageOf(await execute(ORDERS));
        same("the page's end", page.end, "byte-limit");
        same("its close", page.sourceEnd, {});
        return `${page.rows.length} rows`;
      },
    ],
    [
      "a statement that may write is read to its end, and its close says the count",
      async () => {
        const page = await pageOf(await execute("EXECUTE IMMEDIATE 'SELECT * FROM tpch.sf1.lineitem'"), 500);
        same("the page's rows", page.rows.length, 500);
        same("its close", page.sourceEnd, { rowCount: LINEITEM_ROWS });
      },
    ],
    [
      "a value of 30 MiB is answered whole",
      async () => {
        const row = await oneRow(`SELECT n, ${LARGE_VALUE(30)} FROM UNNEST(ARRAY[1]) t(n)`);
        same("the value's length", String(row?.[1]).length, 30 * MIB);
      },
    ],
    [
      "a row of three values of 10 MiB is answered whole",
      async () => {
        const row = await oneRow(`SELECT ${LARGE_VALUE(10)}, ${LARGE_VALUE(10)}, ${LARGE_VALUE(10)}`);
        same(
          "the values' lengths",
          row?.map((value) => String(value).length),
          [10 * MIB, 10 * MIB, 10 * MIB],
        );
      },
    ],
    [
      "a row of 40 MiB is refused with what to ask for instead",
      async () => {
        const refused = await failureOf(async () =>
          pageOf(await execute(`SELECT ${LARGE_VALUE(20)}, ${LARGE_VALUE(20)}`)),
        );
        same(
          "the refusal",
          refused,
          "One row of the result is larger than 32 MiB and cannot be read here, so the statement was ended on the cluster. Select fewer columns, or a part of the largest value, for example with substr().",
        );
      },
    ],
    [
      "a failure in the middle of the rows is the statement's own",
      async () => {
        // The last order of the table, which the cluster has not made while nobody reads. The statement is one that is
        // read to its end, so the failure is met whether it comes before the page is full or after.
        const answer = await execute(
          "EXECUTE IMMEDIATE 'SELECT orderkey, comment, 1 / (orderkey - 6000000) FROM tpch.sf1.orders'",
        );
        same("the page", await failureOf(() => pageOf(answer)), "Division by zero");
      },
    ],
    [
      "a cancel ends a statement whose rows wait",
      async () => {
        const answer = await execute(`${ORDERS} -- cancel-me`, { runId: "run-1" });
        same("the cancel", await calls.cancel?.(handle, { runId: "run-1" }, callContext()), { cancelled: true });
        same("the page", await failureOf(() => pageOf(answer)), "Query was canceled");
        same("the statement", await outcome("cancel-me"), ["FAILED", "USER_CANCELED"]);
      },
    ],
    [
      "a cancel, an abort and both in either order end a statement that has just begun",
      () =>
        cancelInEveryOrder({
          execute: (statement, runId, signal) =>
            calls.execute(handle, { statement, runId, page: { unlimited: true } }, callContext(signal)),
          cancel: (runId) => calls.cancel!(handle, { runId }, callContext()),
          rows: async (statement) => (await pageOf(await execute(statement))).rows,
        }),
    ],
    [
      "a cancel while the first link never left, or was not answered yet, leaves nothing written and nothing running",
      () =>
        cancelOnHeldLink({
          port,
          schema: "memory.default",
          rows: async (statement) => (await pageOf(await execute(statement))).rows,
          open: async (address, socketEgress) => {
            const context = openContext(address.port);
            const { handle: other } = await provider.open({
              ...context,
              connection: { ...context.connection, ...address },
              socketEgress,
            });
            return {
              execute: (statement, runId, signal) =>
                provider.console.execute(other, { statement, runId, page: { unlimited: true } }, callContext(signal)),
              cancel: (runId) => provider.console.cancel!(other, { runId }, callContext()),
              close: () => provider.close(other, callContext()),
            };
          },
        }),
    ],
    [
      "a session that closes while rows wait ends their statement within a second",
      async () => {
        const { handle: other } = await provider.open(openContext(port));
        await calls.execute(other, { statement: `${ORDERS} -- close-me`, page: { unlimited: true } }, callContext());
        await provider.close(other, callContext());
        same("the statement", await outcome("close-me", 1000), ["FAILED", "USER_CANCELED"]);
      },
    ],
    [
      "ten answers wait at once and the tree is read beside them",
      async () => {
        // About 2 MB each: the coordinator holds each page until it is read, and its heap is small.
        const answers = await Promise.all(
          Array.from({ length: 10 }, () => execute("SELECT * FROM tpch.sf1.orders LIMIT 20000")),
        );
        const listed = await provider.objects?.tree?.(
          handle,
          { action: "list", container: ["tpch", "tiny"], kind: "table" },
          callContext(),
        );
        same("the tables", listed !== undefined && "objects" in listed ? listed.objects.length : 0, 8);
        const pages = await Promise.all(answers.map((answer) => pageOf(answer, 1000)));
        same("the pages", new Set(pages.map((page) => page.rows.length)).size, 1);
      },
    ],
    [
      "a table made from a query says how many rows it wrote",
      async () => {
        const answer = await execute("CREATE TABLE memory.default.made AS SELECT * FROM tpch.tiny.orders");
        same("its one row", (await pageOf(answer)).rows, [[15_000]]);
        same("the table", await oneRow("SELECT count(*) FROM memory.default.made"), [15_000]);
      },
    ],
    [
      "a value of every type is the same in a small and in a large result",
      async () => {
        const list = VALUES.map(([sql]) => sql).join(", ");
        const expected = VALUES.map(([, value]) => value);
        same("the small result", await oneRow(`SELECT ${list}`), expected);
        const page = await pageOf(await execute(`SELECT ${list} FROM tpch.tiny.orders`));
        same("the large result's rows", page.rows.length, 15_000);
        for (const row of page.rows) same("a row of the large result", row, expected);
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
      same(`${name}: the next statement`, await oneRow("SELECT 7"), [7]);
      const took = Math.round(performance.now() - started);
      console.log(`ok ${name}${said === undefined ? "" : ` (${said})`}, in ${took} ms, grown by ${growth} MiB`);
      if (growth > GROWTH_MAX_MIB) throw new Error(`${name}: the process grew by over ${GROWTH_MAX_MIB} MiB`);
    }
  } finally {
    clearInterval(watch);
    await provider.close(handle, callContext());
  }
}

async function main(): Promise<void> {
  try {
    const port = startTrino();
    console.log(`Trino container ${CONTAINER} started on 127.0.0.1:${port}`);
    await checks(port);
    console.log("PASS live Trino large-result check");
  } catch (error) {
    console.error("FAIL live Trino large-result check");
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
