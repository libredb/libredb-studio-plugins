/**
 * Live Redis check: a reply nested deeper than the runtime's stack is answered as its JSON, and the connection serves
 * the next command.
 *
 * A Lua table comes back from `EVAL` and `EVAL_RO` as nested RESP arrays, so this script asks a real server for tables
 * nested 1000 and 7990 levels deep through the record's `console.execute`, the call Studio's editor route makes, and
 * checks for each: what the caller got, that a PING after it answers, and that no error escaped a call meanwhile.
 * The package reads the protocol and writes the JSON of a list as its parts come (src/resp.ts, src/replies.ts), so it
 * takes any depth. Ported from Studio's legacy tests/live/redis-nested-reply-live.ts at ee6a8a52f, which ran the same
 * checks through the legacy provider's `query()`, where the deeper one failed with a named error.
 * tests/integration/driver.test.ts holds a reply 200,000 levels deep.
 *
 * A reader that fails the case may allocate without bound, so CI runs this script under `timeout 300`, and its
 * Node bundle under `--max-old-space-size=256` as well; the container runs with `--memory 512m`. It is NOT in `bun run test`: the
 * runner runs only `*.test.ts` files. CI runs it in the "Redis live checks" job of
 * .github/workflows/live-checks.yml, under Bun and then under Node through `bun build --target=node`. It needs Docker and
 * nothing else:
 *
 *   bun providers/redis/tests/live/nested-reply-live.ts
 *
 * The container publishes on a loopback port Docker picks and its name carries a per-run suffix.
 * `LIBREDB_LIVE_REDIS_CONTAINER_PREFIX` replaces the name's prefix for a local run.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { type CallContext, envReader, type OpenPolicy } from "@libredb/provider-sdk/calls";
import { PROVIDER_ERROR_KEY } from "@libredb/provider-sdk/errors";
import { type RedisHandle, redisProviderImpl } from "../../src/provider";

const REDIS_CONTAINER = `${process.env.LIBREDB_LIVE_REDIS_CONTAINER_PREFIX ?? "libredb-live-nested-reply-redis"}-${randomBytes(4).toString("hex")}`;
const RUNTIME = typeof Bun === "undefined" ? "node" : "bun";
/** The editor's policy, the one Studio opens a console session under. */
const EDITOR: OpenPolicy = {
  readOnly: false,
  sendsStatements: true,
  allowExternalFileAccess: false,
  refuseWrites: false,
  managed: false,
  literalSeedFile: false,
};

/** Every error that escaped a call instead of reaching its caller, in order. */
const processEvents: string[] = [];
process.on("uncaughtException", (error) => processEvents.push(`uncaughtException: ${error.message}`));
process.on("unhandledRejection", (reason) =>
  processEvents.push(`unhandledRejection: ${reason instanceof Error ? reason.message : String(reason)}`),
);

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A call with `ms` left on the wall clock, its signal aborting when they pass, as Studio's host builds one. */
function call(ms: number): CallContext {
  return { deadline: Date.now() + ms, signal: AbortSignal.timeout(ms), env: envReader([], () => undefined) };
}

async function startRedis(): Promise<number> {
  docker(["run", "-d", "--rm", "--memory", "512m", "--name", REDIS_CONTAINER, "-p", "127.0.0.1::6379", "redis:8.10.2"]);
  const binding = docker(["port", REDIS_CONTAINER, "6379/tcp"]).trim().split("\n")[0] ?? "";
  const port = Number(binding.slice(binding.lastIndexOf(":") + 1));
  if (!Number.isInteger(port) || port <= 0) throw new Error(`Docker published no port for ${REDIS_CONTAINER}`);
  for (let i = 0; i < 60; i++) {
    try {
      if (docker(["exec", REDIS_CONTAINER, "redis-cli", "ping"]).trim() === "PONG") return port;
    } catch {
      // Not accepting connections yet.
    }
    // oxlint-disable-next-line no-await-in-loop -- the pause before the next PING.
    await sleep(1000);
  }
  throw new Error(`live redis container ${REDIS_CONTAINER} did not answer PING within 60 s`);
}

/** A script whose answer is a Lua table nested `depth` levels deep around the integer 1. */
function nestedScript(verb: "EVAL" | "EVAL_RO", depth: number): string {
  return `${verb} "local root = {} local cur = root for i = 1, ${depth} do local nxt = {} cur[1] = nxt cur = nxt end cur[1] = 1 return root" 0`;
}

/** How a call settled: the error it rejected with, or `undefined` when it answered. Never left pending. */
async function settle(run: () => Promise<unknown>): Promise<Error | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("still pending after 10 s")), 10_000);
  });
  try {
    await Promise.race([run(), pending]);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  } finally {
    clearTimeout(timer);
  }
}

/** The provider error kind the record's failure carries, as Studio's host reads it. */
function kindOf(error: Error): unknown {
  const record = Object.getOwnPropertyDescriptor(error, PROVIDER_ERROR_KEY)?.value as { kind?: unknown } | undefined;
  return record?.kind;
}

const record = redisProviderImpl();

/** One console run of `statement`, its answer's results read and closed, as the editor route reads them: their rows. */
async function execute(handle: RedisHandle, statement: string): Promise<unknown[]> {
  const answer = await record.console.execute(handle, { statement, page: { unlimited: true } }, call(8_000));
  const rows: unknown[] = [];
  for (const result of answer.results) {
    // oxlint-disable-next-line no-await-in-loop -- each result is read and closed in turn, as the route does.
    const batch = await result.next({ maxRows: 10, maxBytes: 65_536, measure: (row) => JSON.stringify(row).length });
    rows.push(...batch.rows);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await result.close();
  }
  return rows;
}

async function check(handle: RedisHandle, verb: "EVAL" | "EVAL_RO", depth: number): Promise<void> {
  const label = `${verb} of a table nested ${depth} levels deep, on ${RUNTIME}`;
  processEvents.length = 0;
  let rows: unknown[] = [];
  const error = await settle(async () => {
    rows = await execute(handle, nestedScript(verb, depth));
  });
  // The script's table is the reply, and each of the `depth` tables in it is one level of the row's JSON.
  const expected = JSON.stringify([[1, `${"[".repeat(depth)}1${"]".repeat(depth)}`]]);
  if (error !== undefined || JSON.stringify(rows) !== expected) {
    const got = error === undefined ? "another answer" : `${String(kindOf(error))}: ${error.message}`;
    throw new Error(`${label}: ${got} (escaped errors: ${processEvents.join(" | ") || "none"})`);
  }
  const ping = await settle(() => execute(handle, "PING"));
  if (ping !== undefined) throw new Error(`${label}: the PING after it failed: ${ping.message}`);
  await sleep(300);
  if (processEvents.length > 0) throw new Error(`${label}: escaped errors: ${processEvents.join(" | ")}`);
  console.log(`ok   ${label}: answered as its JSON; the next PING answered`);
}

async function main(): Promise<void> {
  try {
    const port = await startRedis();
    console.log(`Redis container ${REDIS_CONTAINER} started on 127.0.0.1:${port}`);
    const { handle } = await record.open({
      ...call(30_000),
      engine: "redis",
      connectionId: "live-redis-nested-reply",
      connection: { host: "127.0.0.1", port },
      egress: { blocksPrivateHosts: false, source: "default" },
      trust: { certificates: [] },
      policy: EDITOR,
    });
    let failure: unknown;
    try {
      for (const verb of ["EVAL", "EVAL_RO"] as const) {
        // oxlint-disable-next-line no-await-in-loop -- the checks share one handle and one list of escaped errors.
        for (const depth of [1000, 7990]) await check(handle, verb, depth);
      }
    } catch (error) {
      failure = error;
    }
    // Bounded: a connection left waiting never answers the QUIT a close sends.
    const closed = await settle(() => record.close(handle, call(10_000)));
    if (failure !== undefined) throw failure;
    if (closed !== undefined) throw new Error(`close after the checks: ${closed.message}`);
  } catch (error) {
    console.error("FAIL live Redis nested-reply check");
    console.error(error);
    // exitCode, not process.exit(1): exit would skip the finally below and leave the container running.
    process.exitCode = 1;
  } finally {
    try {
      docker(["rm", "-f", REDIS_CONTAINER]);
    } catch {
      // Container may not exist or may already have been removed.
    }
  }
}

await main();
