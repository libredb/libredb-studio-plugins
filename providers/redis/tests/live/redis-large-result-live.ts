/**
 * Live Redis check: a reply of any size is read as Studio asks for it, on Redis and on Valkey.
 *
 * The peer of tests/integration/rows-as-asked.test.ts sends what a test writes down. This script drives the same calls,
 * the package's served record and the SDK's own pump, against real servers, which make a reply whole before they send
 * it and hold what is not read yet. For each case it checks the page and that the session then answers its next
 * command; and over all of them that the process never held a reply, and that no connection was left behind.
 *
 * It is NOT in `bun scripts/run-tests.ts`: the runner excludes `tests/live/` by name (`EXCLUDED` in
 * `scripts/runner/discover.ts`).
 * CI runs it in the "Redis live checks" job of .github/workflows/live-checks.yml, under Bun and then under Node through
 * `bun build --target=node`, there with an old space of 256 MiB, which the large replies do not fit.
 * It needs Docker and nothing else, from providers/redis:
 *
 *   bun run live:large-result
 *
 * The containers run one after the other under `--memory 2g`, each on a loopback port Docker picks and with a per-run
 * suffix in its name. `LIBREDB_LIVE_REDIS_CONTAINER_PREFIX` replaces the name's prefix for a local run. The password is
 * drawn for each run.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  BATCH_MAX_BYTES,
  type CallContext,
  defineProvider,
  envReader,
  type ExecuteAnswer,
  type Page,
  PAGE_MAX_BYTES,
  pumpPage,
  type ResultSource,
  type TreeAnswerOf,
} from "@libredb/provider-sdk/calls";
import { serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { REDIS_FUNCTIONS } from "../../src/functions";
import { redisProviderImpl } from "../../src/provider";
import { openContext } from "../helpers/served";

const IMAGES = ["redis:8.10.2", "valkey/valkey:9.1.2"];
const PREFIX = process.env.LIBREDB_LIVE_REDIS_CONTAINER_PREFIX ?? "libredb-live-large-result-redis";
const secret = randomBytes(12).toString("hex");

const MIB = 1_048_576;
const ITEMS = 1_000_000;
const FIELDS = 500_000;
const ENTRIES = 5_000;
/** The most this process may grow by in a case: a page of a million small rows, and what the runtime takes beside it. */
const GROWTH_MAX_MIB = 700;
/** The most it may grow by where a row is refused unread. */
const REFUSED_GROWTH_MAX_MIB = 50;

/** What the cases read: each script fills one key. A `SETRANGE` past a value's end fills it with zero bytes. */
const SEEDS = [
  `redis.call('SETRANGE', 'large', ${400 * MIB - 1}, 'x')`,
  `redis.call('SETRANGE', 'zeros', ${20 * MIB - 1}, '\\0')`,
  `redis.call('SET', 'value', string.rep('x', ${30 * MIB}))`,
  // Its last letter makes the text one of two bytes a character in memory.
  `redis.call('SET', 'wide', string.rep('x', ${30 * MIB}) .. '\\228\\184\\173')`,
  `for n = 1, ${ITEMS} do redis.call('RPUSH', 'list', 'item ' .. n) end`,
  `for n = 1, ${FIELDS} do redis.call('HSET', 'hash', 'field ' .. n, 'value ' .. n) end`,
  `local body = string.rep('x', 20000) for n = 1, ${ENTRIES} do redis.call('XADD', 'stream', n .. '-0', 'body', body, 'n', n) end`,
];

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A server in its container. */
class LiveServer {
  readonly container = `${PREFIX}-${randomBytes(4).toString("hex")}`;

  constructor(readonly image: string) {}

  cli(...words: string[]): string {
    return docker(["exec", "-e", `REDISCLI_AUTH=${secret}`, this.container, "redis-cli", ...words]).trim();
  }

  /** How many connections the server has, the one that asks among them. */
  clients(): number {
    return Number(/^connected_clients:(\d+)/m.exec(this.cli("INFO", "clients"))?.[1]);
  }

  async start(): Promise<number> {
    const limits = ["--memory", "2g", "--cpus", "1"];
    const server = [
      this.image.startsWith("redis") ? "redis-server" : "valkey-server",
      "--save",
      "",
      "--requirepass",
      secret,
    ];
    docker(["run", "-d", "--rm", "--name", this.container, ...limits, "-p", "127.0.0.1::6379", this.image, ...server]);
    const binding = docker(["port", this.container, "6379/tcp"]).trim().split("\n")[0] ?? "";
    const port = Number(binding.slice(binding.lastIndexOf(":") + 1));
    if (!Number.isInteger(port) || port <= 0) throw new Error(`Docker published no port for ${this.container}`);
    for (let i = 0; i < 60; i++) {
      try {
        if (this.cli("PING") === "PONG") break;
      } catch {
        // Not accepting connections yet.
      }
      // oxlint-disable-next-line no-await-in-loop -- the pause before the next PING.
      await sleep(1000);
    }
    for (const seed of SEEDS) this.cli("EVAL", seed, "0");
    return port;
  }

  remove(): void {
    try {
      docker(["rm", "-f", "-v", this.container]);
    } catch {
      // The container may not exist or may already have been removed.
    }
  }
}

function callContext(signal: AbortSignal = AbortSignal.timeout(60_000)): CallContext {
  return { deadline: Date.now() + 60_000, signal, env: envReader([], () => undefined) };
}

/** Fails the check unless `seen` and `expected` are the same JSON. */
function same(what: string, seen: unknown, expected: unknown): void {
  const [got, wanted] = [JSON.stringify(seen), JSON.stringify(expected)];
  if (got !== wanted) throw new Error(`${what}: ${got}, not ${wanted}`);
}

const sourceOf = (answer: ExecuteAnswer): ResultSource => answer.results[0] as ResultSource;

/** One page of the answer, at most `maxRows` rows of it. */
function pageOf(answer: ExecuteAnswer, maxRows = Number.MAX_SAFE_INTEGER): Promise<Page> {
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

/** A session of the served record, and the calls the cases make on it. */
async function session(port: number) {
  const provider = serve(defineProvider(manifest, redisProviderImpl(), REDIS_FUNCTIONS));
  const { handle } = await provider.open(
    openContext({ host: "127.0.0.1", port, password: secret }, undefined, callContext()),
  );
  const execute = (statement: string, scope?: string, ctx = callContext()): Promise<ExecuteAnswer> =>
    provider.console.execute(
      handle,
      { statement, page: { unlimited: true }, ...(scope === undefined ? {} : { scope }) },
      ctx,
    );
  return {
    execute,
    rowsOf: async (statement: string, scope?: string) => (await pageOf(await execute(statement, scope))).rows,
    endScope: (scope: string) => provider.console.endScope?.(handle, { scope }, callContext()),
    keyspaces: async () => {
      const answer = await provider.objects?.tree?.(handle, { action: "containers" }, callContext());
      return (answer as TreeAnswerOf<"containers">).containers;
    },
    close: () => provider.close(handle, callContext()),
  };
}

type Session = Awaited<ReturnType<typeof session>>;

/** The beginning of the sentence for a row of `mib` MiB. */
const tooLarge = (mib: number): string =>
  `The command ran, and a row of its reply takes ${mib} MiB or more, where at most ${PAGE_MAX_BYTES / MIB} MiB of one row are read.`;

/** Reads a large reply's first page, and says how much of it that was. */
async function firstPage({ execute }: Session, statement: string, count: number, last: (at: number) => unknown[]) {
  const answer = await execute(statement);
  same("the reply's count", sourceOf(answer).rowCount, count);
  const page = await pageOf(answer);
  same("its last row", page.rows.at(-1), last(page.rows.length));
  if (page.end !== "done") same("the page's end", page.end, "byte-limit");
  else same("the rows of a whole reply", page.rows.length, count);
  return `${page.rows.length} rows, ${Math.round(page.bytes / MIB)} MiB`;
}

/** Each case: its name, what it does, and the most this process may grow by in it where that is less than for a page. */
function casesOn(on: Session): [string, () => Promise<unknown>, number?][] {
  const { execute, rowsOf, endScope, keyspaces } = on;
  return [
    [
      "GET of 400 MiB is refused with what to ask for instead",
      async () => {
        same("the refusal", (await failureOf(() => execute("GET large"))).startsWith(tooLarge(400)), true);
        // Long enough for the memory to be looked at.
        await sleep(100);
      },
      REFUSED_GROWTH_MAX_MIB,
    ],
    [
      "GET of 30 MiB is answered whole",
      async () => {
        const [row] = await rowsOf("GET value");
        same("its length", String(row?.[0]).length, 30 * MIB);
      },
    ],
    [
      "GET of 30 MiB with a letter outside Latin-1 is answered whole",
      async () => {
        const [row] = await rowsOf("GET wide");
        same("its length", String(row?.[0]).length, 30 * MIB + 1);
        same("its last letter", String(row?.[0]).at(-1), "\u4e2d");
      },
    ],
    [
      `LRANGE of ${ITEMS} items is a page, and says how many there are`,
      () => firstPage(on, "LRANGE list 0 -1", ITEMS, (at) => [at, `item ${at}`]),
    ],
    [
      `HGETALL of ${FIELDS} fields is a page, and says how many there are`,
      async () => {
        const answer = await execute("HGETALL hash");
        same("the reply's count", sourceOf(answer).rowCount, FIELDS);
        const { rows } = await pageOf(answer);
        // A hash has no order; each field is beside its own value.
        const paired = rows.every(([field, value]) => String(field).slice(6) === String(value).slice(6));
        same("its fields beside their values", paired, true);
        return `${rows.length} rows`;
      },
    ],
    [
      `XRANGE of ${ENTRIES} entries of 20,000 bytes is a page`,
      () => firstPage(on, "XRANGE stream - +", ENTRIES, (at) => [`${at}-0`, "x".repeat(20_000), String(at)]),
    ],
    [
      "a list inside a list of a script is a row, and one that takes too much is refused",
      async () => {
        const nested = (count: number) =>
          `EVAL "local list = {} for n = 1, ${count} do list[n] = n end return {1, {list}}" 0`;
        const rows = await rowsOf(nested(20_000));
        same("its rows", [rows.length, rows[0], String(rows[1]?.[1]).slice(0, 7)], [2, [1, "1"], "[[1,2,3"]);
        const large = await failureOf(async () => pageOf(await execute(nested(5_000_000))));
        same("the refusal", large.startsWith(tooLarge(33)), true);
        // Each zero byte takes six in the answer.
        const zeros = await failureOf(async () =>
          pageOf(await execute(`EVAL "return {{redis.call('GET', 'zeros')}}" 0`)),
        );
        same("the refusal of the zero bytes", zeros.startsWith(tooLarge(121)), true);
      },
    ],
    [
      "a reply that waits five seconds for its reader keeps nobody waiting, and goes on",
      async () => {
        const answer = await execute("LRANGE list 0 -1");
        const until = performance.now() + 5_000;
        let slowest = 0;
        while (performance.now() < until) {
          const started = performance.now();
          // oxlint-disable-next-line no-await-in-loop -- one read after the other, each beside the waiting reply.
          same("another run", await rowsOf("GET missing"), [["(nil)"]]);
          // oxlint-disable-next-line no-await-in-loop -- as above.
          same("a tree read", (await keyspaces()).length, 16);
          slowest = Math.max(slowest, performance.now() - started);
          // oxlint-disable-next-line no-await-in-loop -- as above.
          await sleep(100);
        }
        if (slowest > 1_000) throw new Error(`a run and a tree read took ${Math.round(slowest)} ms beside it`);
        same("its hundredth row", (await pageOf(answer, 100)).rows.at(-1), [100, "item 100"]);
        return `the slowest run and tree read beside it took ${Math.round(slowest)} ms`;
      },
    ],
    [
      "a MULTI left open is its scope's alone, and is rolled back at the scope's end",
      async () => {
        same("the MULTI", await rowsOf("MULTI", "one"), [["OK"]]);
        same("a command in it", await rowsOf("SET kept no", "one"), [["QUEUED"]]);
        same("another scope's run", await rowsOf("GET kept", "two"), [["(nil)"]]);
        same("the other scope's end", await endScope("two"), { openTransaction: "none" });
        same("the scope's end", await endScope("one"), { openTransaction: "rolled-back" });
        same("the key", await rowsOf("GET kept"), [["(nil)"]]);
      },
    ],
    [
      "a cancel while rows wait ends the reading",
      async () => {
        const stop = new AbortController();
        const answer = await execute("LRANGE list 0 -1", undefined, callContext(stop.signal));
        stop.abort();
        await sourceOf(answer).close();
      },
    ],
  ];
}

async function checks(server: LiveServer, port: number): Promise<void> {
  const atStart = server.clients();
  const on = await session(port);
  await on.rowsOf("PING");
  /** What this process took as the last case began, and the most it grew by since, in MiB. */
  let rssAtStart = 0;
  let growth = 0;
  const watch = setInterval(() => {
    growth = Math.max(growth, Math.round((process.memoryUsage.rss() - rssAtStart) / MIB));
  }, 20);
  try {
    for (const [name, run, most = GROWTH_MAX_MIB] of casesOn(on)) {
      // What the case before left is not this one's.
      if (typeof Bun !== "undefined") Bun.gc(true);
      const started = performance.now();
      rssAtStart = process.memoryUsage.rss();
      growth = 0;
      // oxlint-disable-next-line no-await-in-loop -- one case at a time, so the next one shows what it left.
      const said = await run();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      same(`${name}: the next command`, await on.rowsOf("PING"), [["PONG"]]);
      const took = Math.round(performance.now() - started);
      console.log(`ok ${name}${said === undefined ? "" : ` (${said})`}, in ${took} ms, grown by ${growth} MiB`);
      if (growth > most) throw new Error(`${name}: the process grew by over ${most} MiB`);
    }
  } finally {
    clearInterval(watch);
    await on.close();
  }
  await sameClients(server, "after the session closed", atStart);

  const again = await session(port);
  try {
    await again.rowsOf("PING");
    const before = server.clients();
    for (let round = 0; round < 20; round += 1) {
      const statement = ["GET large", "LRANGE list 0 -1", "HGETALL hash", "GET missing"][round % 4]!;
      // oxlint-disable-next-line no-await-in-loop -- one after another, each on what the one before left.
      await again.execute(statement).then(
        (answer) => pageOf(answer, 10),
        (error: Error) => same("the refusal", error.message.startsWith(tooLarge(400)), true),
      );
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await again.rowsOf("PING");
    }
    await sameClients(server, "after twenty commands", before);
  } finally {
    await again.close();
  }
  await sameClients(server, "after the second session closed", atStart);
  console.log("ok twenty commands one after another leave as many connections as there were");
}

/** Fails unless the server has `expected` connections, once it noticed the ones that were closed. */
async function sameClients(server: LiveServer, when: string, expected: number): Promise<void> {
  let seen = server.clients();
  for (let waits = 0; waits < 20 && seen !== expected; waits += 1) {
    // oxlint-disable-next-line no-await-in-loop -- the server is asked again until it noticed.
    await sleep(100);
    seen = server.clients();
  }
  same(`the server's connections ${when}`, seen, expected);
}

for (const image of IMAGES) {
  const server = new LiveServer(image);
  try {
    // oxlint-disable-next-line no-await-in-loop -- one container at a time.
    const port = await server.start();
    console.log(`${image} container ${server.container} started on 127.0.0.1:${port}`);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await checks(server, port);
    console.log(`PASS live large-result check on ${image}`);
  } catch (error) {
    console.error(`FAIL live large-result check on ${image}`);
    console.error(error);
    // exitCode, not process.exit(1): exit would skip the finally below and leave the container running.
    process.exitCode = 1;
  } finally {
    server.remove();
  }
}
