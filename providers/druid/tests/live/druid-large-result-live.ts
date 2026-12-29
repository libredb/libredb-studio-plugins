/**
 * Live Druid check: a result of a million rows is read as Studio asks for it, and what its close does to its statement.
 *
 * The listener of tests/integration/rows-as-asked.test.ts sends what a test writes down. This script drives the same
 * calls, the package's served record and the SDK's own pump, against a real Broker, which decides itself how it cuts an
 * answer, what it sends for each type and how a statement that fails among its rows looks. For each case it checks the
 * page, what the source says as it closes and what the Broker still has to send, that the session then answers its next
 * statement, and that the process never held the result.
 *
 * It is NOT in `bun scripts/run-tests.ts`: the runner excludes `tests/live/` by name (`EXCLUDED` in
 * `scripts/runner/discover.ts`).
 * CI runs it in the "Druid live checks" job of .github/workflows/live-checks.yml, under Bun and then under Node through
 * `bun build --target=node`, there with an old space of 256 MiB, which a million rows held at once do not fit.
 * It needs Docker and nothing else, from providers/druid:
 *
 *   bun run live:large-result
 *
 * A Broker does not start without a Coordinator, nor either without ZooKeeper, so there are three containers, of 3.5 GB
 * together and on a network of their own. They hold no datasource: the statements make their rows in the Broker itself.
 * The Broker publishes on a loopback port Docker picks, and every name carries a per-run suffix.
 * `LIBREDB_LIVE_DRUID_CONTAINER_PREFIX` replaces the names' prefix for a local run.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  BATCH_MAX_BYTES,
  type CallContext,
  defineProvider,
  type ExecuteAnswer,
  type OpenContext,
  type Page,
  PAGE_MAX_BYTES,
  pumpPage,
  type ResultSource,
  staysTextWarning,
} from "@libredb/provider-sdk/calls";
import { serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { openHttpTransport } from "../../src/http-transport";
import { DRUID_FUNCTIONS } from "../../src/overlay";
import { druidProviderImpl } from "../../src/provider";
import { LOOPBACK_LOOKUP } from "../helpers/http-server";

const PREFIX = `${process.env.LIBREDB_LIVE_DRUID_CONTAINER_PREFIX ?? "libredb-live-large-result-druid"}-${randomBytes(4).toString("hex")}`;
const NETWORK = `${PREFIX}-net`;
const ZOOKEEPER = `${PREFIX}-zk`;
const COORDINATOR = `${PREFIX}-coordinator`;
const BROKER = `${PREFIX}-broker`;

const MIB = 1_048_576;
/** The most this process may grow over its start, garbage that was not collected yet with it. A million rows are 1 GB. */
const GROWTH_MAX_MIB = 800;

/** The numbers under `count`, as the elements of an array. */
const numbers = (count: number) => Array.from({ length: count }, (_, at) => at).join(",");
/** What a statement reads `thousands` thousand rows from, numbered by `N`. */
const rowsFrom = (thousands: number) =>
  `FROM UNNEST(ARRAY[${numbers(thousands)}]) AS a(x) CROSS JOIN UNNEST(ARRAY[${numbers(1000)}]) AS b(x)`;
const N = "a.x * 1000 + b.x";
/** A text of 1000 characters that ends in the row's own number. */
const BODY = "CONCAT(REPEAT('x', 997), LPAD(CAST(b.x AS VARCHAR), 3, '0'))";
/** A million rows of about 1 KB. */
const MILLION = `SELECT ${N} AS n, ${BODY} AS body ${rowsFrom(1000)}`;
/** What makes a statement one that is not known to only read, and changes nothing. */
const SETS = "SET useCache = false;";

/** One value of each family of types, and what each crosses as. */
const VALUES: readonly (readonly [string, unknown])[] = [
  ["TRUE", true],
  ["42", 42],
  ["9007199254740993", "9007199254740993"],
  ["CAST(9223372036854775807 AS BIGINT)", "9223372036854775807"],
  ["CAST(1.5 AS REAL)", 1.5],
  ["CAST(-2.5E-7 AS DOUBLE)", -2.5e-7],
  ["CAST(1.23 AS DECIMAL(10, 2))", 1.23],
  ["'\u0131\u015f\u0131k \u6f22\u5b57 \u{1f9ed} \"],[\\'", '\u0131\u015f\u0131k \u6f22\u5b57 \u{1f9ed} "],[\\'],
  ["''", ""],
  ["DATE '2026-12-28'", "2026-12-28T00:00:00.000Z"],
  ["TIMESTAMP '2026-12-28 01:02:03.456'", "2026-12-28T01:02:03.456Z"],
  ["ARRAY[9007199254740993, NULL]", "[9007199254740993,null]"],
  ["ARRAY['a', 'b\"]']", '["a","b\\"]"]'],
  ["JSON_OBJECT('a': 9007199254740993, 'b': ARRAY[1])", '{"a":9007199254740993,"b":[1]}'],
  ["CAST(NULL AS VARCHAR)", null],
  ["CAST(NULL AS BIGINT)", null],
];

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts one Druid server of the image on the network, with the image's smallest configuration. */
function startDruid(service: string, name: string, limits: string[], options: string[] = []): void {
  docker([
    ...["run", "-d", "--name", name, "--network", NETWORK, ...limits],
    ...["-e", "DRUID_SINGLE_NODE_CONF=nano-quickstart", "-e", `druid_zk_service_host=${ZOOKEEPER}`],
    ...["-e", 'druid_extensions_loadList=["druid-multi-stage-query"]'],
    ...["-e", "druid_lookup_enableLookupSyncOnStartup=false"],
    ...options,
    "apache/druid:37.0.0",
    service,
  ]);
}

/** Starts the three servers, and answers the host port of the Broker's 8082. It is ready later, see `opened`. */
function startBroker(): number {
  docker(["network", "create", NETWORK]);
  docker([
    ...["run", "-d", "--name", ZOOKEEPER, "--network", NETWORK, "--memory", "512m", "--cpus", "0.25"],
    "zookeeper:3.9.3",
  ]);
  startDruid("coordinator", COORDINATOR, ["--memory", "1g", "--cpus", "0.5"]);
  // Each answer that waits to be read holds one of the Broker's HTTP threads, of which that configuration has six.
  // The heap is raised too: a text of 40 MB stands in it several times over.
  startDruid(
    "broker",
    BROKER,
    ["--memory", "2g", "--cpus", "1.25"],
    ["-e", "druid_server_http_numThreads=40", "-e", "DRUID_XMX=1g", "-p", "127.0.0.1::8082"],
  );
  const binding = docker(["port", BROKER, "8082/tcp"]).trim().split("\n")[0] ?? "";
  const port = Number(binding.slice(binding.lastIndexOf(":") + 1));
  if (!Number.isInteger(port) || port <= 0) throw new Error(`Docker published no port for ${BROKER}: "${binding}"`);
  return port;
}

/** How many of the Broker's connections hold bytes that the other side has not taken. */
function waitingAnswers(): number {
  const lines = docker(["exec", BROKER, "cat", "/proc/net/tcp", "/proc/net/tcp6"]).split("\n");
  return lines.filter((line) => {
    const [, local, , state, queues] = line.trim().split(/\s+/);
    // Port 8082, an established connection, and a queue of its own to send.
    return local?.endsWith(":1F92") && state === "01" && !queues?.startsWith("00000000:");
  }).length;
}

/** The bytes the Broker has sent. */
const sentBytes = () => Number(docker(["exec", BROKER, "cat", "/sys/class/net/eth0/statistics/tx_bytes"]));

/**
 * Fails the check unless `count` answers wait on the Broker. A closed answer is gone within a second; one that waits is
 * given longer, since a fresh Broker on a slow machine takes more than that until its answer fills the socket.
 */
async function answersWait(when: string, count: number): Promise<void> {
  const until = performance.now() + (count > 0 ? 30_000 : 1000);
  // The count that ends the wait is the one that is judged: a socket may drain for a moment before another look.
  let waiting = waitingAnswers();
  while (waiting !== count && performance.now() < until) {
    // oxlint-disable-next-line no-await-in-loop -- the Broker fills a socket, and sees a closed one, a moment later.
    await sleep(50);
    waiting = waitingAnswers();
  }
  same(`${when}: the answers that wait on the Broker`, waiting, count);
}

function callContext(): CallContext {
  return {
    deadline: Date.now() + 300_000,
    signal: AbortSignal.timeout(300_000),
    env: { get: () => undefined },
    socketEgress: { lookup: () => LOOPBACK_LOOKUP("127.0.0.1")! },
  };
}

function openContext(port: number): OpenContext {
  return {
    ...callContext(),
    engine: "druid",
    connectionId: "druid-1",
    connection: { host: "127.0.0.1", port },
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

const provider = serve(defineProvider(manifest, druidProviderImpl(openHttpTransport), DRUID_FUNCTIONS));

/** The session, once the Broker answers a statement: its open sends one. */
async function opened(port: number) {
  let lastError: unknown;
  for (let i = 0; i < 180; i++) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- the Broker is polled until it answers.
      return (await provider.open(openContext(port))).handle;
    } catch (error) {
      lastError = error;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await sleep(1000);
    }
  }
  throw new Error(`the live Druid Broker did not answer: ${lastError}`);
}

async function checks(port: number): Promise<void> {
  const handle = await opened(port);
  const execute = (statement: string, session = handle): Promise<ExecuteAnswer> =>
    provider.console.execute(session, { statement, page: { unlimited: true } }, callContext());
  const oneRow = async (statement: string) => (await pageOf(await execute(statement))).rows[0];

  const atStart = process.memoryUsage.rss();
  /** The most this process grew over its start, in MiB, since the last case began. */
  let growth = 0;
  const watch = setInterval(() => {
    growth = Math.max(growth, Math.round((process.memoryUsage.rss() - atStart) / MIB));
  }, 20);

  const cases: [string, () => Promise<unknown>][] = [
    [
      "a page of 500 of a million rows leaves the rest unsent",
      async () => {
        const before = sentBytes();
        const answer = await execute(MILLION);
        await answersWait("the page", 1);
        const page = await pageOf(answer, 500);
        same("the page's rows", page.rows.length, 500);
        same("its close", page.sourceEnd, {});
        await answersWait("its close", 0);
        const sent = Math.round((sentBytes() - before) / MIB);
        if (sent > 100) throw new Error(`the Broker sent ${sent} MiB for a page of 500 rows`);
        return `${sent} MiB sent`;
      },
    ],
    [
      "a page of a million rows is full at 32 MiB",
      async () => {
        const page = await pageOf(await execute(MILLION));
        same("the page's end", page.end, "byte-limit");
        same("its close", page.sourceEnd, {});
        await answersWait("its close", 0);
        return `${page.rows.length} rows`;
      },
    ],
    [
      "a statement that is not known to only read is read to its end, and its close says the count",
      async () => {
        const page = await pageOf(await execute(`${SETS} ${MILLION}`), 500);
        same("the page's rows", page.rows.length, 500);
        same("its close", page.sourceEnd, { rowCount: 1_000_000 });
      },
    ],
    [
      "a text of 30 MB is answered whole",
      async () => {
        same("its length", String((await oneRow("SELECT REPEAT('x', 30000000)"))?.[0]).length, 30_000_000);
      },
    ],
    [
      "a text of 30 MB with one letter outside Latin-1 is answered whole",
      async () => {
        const row = await oneRow("SELECT CONCAT('\u0131', REPEAT('x', 30000000))");
        same("its length", String(row?.[0]).length, 30_000_001);
        same("its first letters", String(row?.[0]).slice(0, 2), "\u0131x");
      },
    ],
    [
      "a text of 40 MB is refused with what to ask for instead",
      async () => {
        const refused = await failureOf(async () => pageOf(await execute("SELECT REPEAT('x', 40000000)")));
        same(
          "the refusal",
          refused,
          "One row of the result is larger than 32 MiB and cannot be read here, so the result was not read further. Select fewer columns, or a part of the largest value, for example with SUBSTRING().",
        );
        await answersWait("the refusal", 0);
      },
    ],
    [
      "an array of 270,000 items is the server's own text where arrays are asked for, and one of two is read",
      async () => {
        const items = (text: string) => `SELECT STRING_TO_ARRAY(${text}, ',') AS items`;
        const answer = await execute(
          `SET sqlStringifyArrays = false; ${items("'1,2'")} UNION ALL ${items("REPEAT('1,', 270000)")}`,
        );
        const { rows, sourceEnd } = await pageOf(answer);
        same("the array of two", rows[0]?.[0], ["1", "2"]);
        same("the type of the other", typeof rows[1]?.[0], "string");
        const read = JSON.parse(String(rows[1]?.[0])) as unknown[];
        same("its items", read.slice(0, 270_000).every((item) => item === "1") && read.length >= 270_000, true);
        same("the close", sourceEnd, { rowCount: 2, warnings: [staysTextWarning(["items"])] });
      },
    ],
    [
      "a failure in the middle of the rows is no complete result",
      async () => {
        const answer = await execute(`${SETS} SELECT ${N}, ${BODY}, 1 / (${N} - 900000) ${rowsFrom(1000)}`);
        same(
          "the page",
          await failureOf(() => pageOf(answer, 500)),
          "Druid ended the response before it was complete, so the result is incomplete",
        );
      },
    ],
    [
      "a session that closes while rows wait leaves nothing to send within a second",
      async () => {
        const other = await opened(port);
        await execute(MILLION, other);
        await answersWait("the session", 1);
        await provider.close(other, callContext());
        await answersWait("the close", 0);
      },
    ],
    [
      "ten answers wait at once and the tree is read beside them",
      async () => {
        const answers = await Promise.all(Array.from({ length: 10 }, () => execute(MILLION)));
        await answersWait("the ten", 10);
        const listed = await provider.objects?.tree?.(
          handle,
          { action: "list", container: ["sys"], kind: "system_table" },
          callContext(),
        );
        if (listed === undefined || !("objects" in listed) || listed.objects.length === 0)
          throw new Error(`the tree listed no table: ${JSON.stringify(listed)}`);
        const pages = await Promise.all(answers.map((answer) => pageOf(answer, 1000)));
        same(
          "the pages",
          pages.map((page) => page.rows.length),
          pages.map(() => 1000),
        );
        await answersWait("their closes", 0);
      },
    ],
    [
      "a value of every type is the same in a small and in a large result",
      async () => {
        const list = VALUES.map(([sql], at) => `${sql} AS c${at}`).join(", ");
        const expected = VALUES.map(([, value]) => value);
        same("the small result", await oneRow(`SELECT ${list}`), expected);
        const page = await pageOf(await execute(`SELECT ${list} ${rowsFrom(15)}`));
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
  } catch (error) {
    // Told here, so that a close that fails after it does not take its place.
    console.error(error);
    throw error;
  } finally {
    clearInterval(watch);
    await provider.close(handle, callContext());
  }
}

async function main(): Promise<void> {
  try {
    const port = startBroker();
    console.log(`Druid Broker ${BROKER} started on 127.0.0.1:${port}`);
    await checks(port);
    console.log("PASS live Druid large-result check");
  } catch (error) {
    console.error("FAIL live Druid large-result check");
    console.error(error);
    // exitCode, not process.exit(1): exit would skip the finally below and leave the container running.
    process.exitCode = 1;
  } finally {
    for (const args of [
      ...[BROKER, COORDINATOR, ZOOKEEPER].map((name) => ["rm", "-f", "-v", name]),
      ["network", "rm", NETWORK],
    ]) {
      try {
        docker(args);
      } catch {
        // It may not exist, where the start failed before it.
      }
    }
  }
}

await main();
