/**
 * Live Couchbase check: a large result is read as Studio asks for it, what only reads is gone from the server once
 * Studio has what it wants, and what writes runs to its end however few of its rows are read.
 *
 * The listener of tests/integration/rows-as-asked.test.ts sends what a test writes down. This script drives the same
 * calls, the package's served record and the SDK's own pump, against a real cluster, which decides itself when it waits
 * inside a write, what it does with a closed connection and how it ends an answer it cannot finish. For each case it
 * checks the rows and what the source says as it closes, that the server runs none of this check's statements any more
 * and that the session then answers its next one; and it prints how much the process grew.
 *
 * It is NOT in `bun scripts/run-tests.ts`: the runner excludes `tests/live/` by name (`EXCLUDED` in
 * `scripts/runner/discover.ts`). CI runs it in the "Couchbase live checks" job of .github/workflows/live-checks.yml,
 * under Bun and then under Node through `bun build --target=node`, there with an old space of 96 MiB, which the largest
 * result does not fit. It needs Docker and nothing else, from providers/couchbase:
 *
 *   bun run live:large-result
 *
 * The container publishes on loopback ports Docker picks, runs under `--memory 2g`, and its name carries a per-run
 * suffix. `LIBREDB_LIVE_COUCHBASE_CONTAINER_PREFIX` replaces the name's prefix for a local run. The password is drawn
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
  type Page,
  PAGE_MAX_BYTES,
  pumpPage,
  type ResultSource,
} from "@libredb/provider-sdk/calls";
import { serve } from "@libredb/provider-sdk/testing";
import record from "../../src/index";

/** couchbase:community-8.0.2 */
const IMAGE = "couchbase@sha256:9c5f54859e0802ad0eef0bdf1c56e89b26f1fdde4791579f968d418cabe4fb27";
const CONTAINER = `${process.env.LIBREDB_LIVE_COUCHBASE_CONTAINER_PREFIX ?? "libredb-live-large-result-cb"}-${randomBytes(4).toString("hex")}`;
const USER = "libredb";
const BUCKET = "shop";
const secret = `cb-${randomBytes(12).toString("hex")}`;

/** The rows of the largest result, about 1 KB each, so 250 MB together. */
const ROWS = 250_000;
/** `rows` rows in their order. One list holds at most 20 MiB on the server, so they are counted in two. */
const ordered = (rows: number): string =>
  `SELECT a * 1000 + b AS id, REPEAT("a line of text, ", 60) AS note FROM ARRAY_RANGE(0, ${rows / 1000}) AS a UNNEST ARRAY_RANGE(0, 1000) AS b`;
const DOCUMENTS = 20_000;
/** The most this process may grow over its start: a page of 32 MiB twice over, and what the runtime takes beside it. */
const GROWTH_MAX_MIB = 500;

function must(holds: boolean, what: string): asserts holds {
  if (!holds) throw new Error(what);
}

/** Fails the check unless `seen` and `expected` are the same JSON. */
function same(what: string, seen: unknown, expected: unknown): void {
  const [got, wanted] = [JSON.stringify(seen), JSON.stringify(expected)];
  must(got === wanted, `${what}: ${got?.slice(0, 500)}, not ${wanted?.slice(0, 500)}`);
}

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

/** Asks `attempt` again each second until it answers, for two minutes. */
async function untilAnswered<T>(what: string, attempt: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- the server is polled until it answers.
      return await attempt();
    } catch (error) {
      if (i === 120) throw new Error(`${what} did not come about: ${String(error)}`, { cause: error });
    }
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await sleep(1000);
  }
}

/** The host port Docker published for the container's `port`, from `docker port`'s `127.0.0.1:49153`. */
function publishedPort(port: number): number {
  const binding =
    docker(["port", CONTAINER, `${port}/tcp`])
      .trim()
      .split("\n")[0] ?? "";
  const published = Number(binding.slice(binding.lastIndexOf(":") + 1));
  if (!Number.isInteger(published) || published <= 0) throw new Error(`Docker published no port: "${binding}"`);
  return published;
}

interface Cluster {
  readonly port: number;
  /** One statement on a connection of its own beside the package's, answering its rows. */
  ask(statement: string): Promise<Record<string, unknown>[]>;
}

async function startCluster(): Promise<Cluster> {
  docker([
    ...["run", "-d", "--name", CONTAINER, "--memory", "2g", "--memory-swap", "2g", "--cpus", "2"],
    ...["-p", "127.0.0.1::8091", "-p", "127.0.0.1::8093", IMAGE],
  ]);
  const [port, queryPort] = [publishedPort(8091), publishedPort(8093)];
  const authorization = `Basic ${Buffer.from(`${USER}:${secret}`).toString("base64")}`;
  const post = async (to: number, path: string, form: Record<string, string>, method = "POST"): Promise<string> => {
    const answer = await fetch(`http://127.0.0.1:${to}/${path}`, {
      method,
      body: new URLSearchParams(form),
      headers: { authorization },
    });
    const text = await answer.text();
    must(answer.ok, `${path} answered ${answer.status}: ${text.slice(0, 500)}`);
    return text;
  };
  const ask = async (statement: string): Promise<Record<string, unknown>[]> => {
    const text = await post(queryPort, "query/service", { statement, query_context: `default:\`${BUCKET}\`` });
    return (JSON.parse(text) as { results: Record<string, unknown>[] }).results;
  };
  await untilAnswered("the cluster", async () => {
    const answer = await fetch(`http://127.0.0.1:${port}/ui/index.html`);
    must(answer.ok, `the management port answered ${answer.status}`);
  });
  await post(port, "clusterInit", {
    clusterName: "live",
    services: "kv,n1ql,index",
    memoryQuota: "256",
    indexMemoryQuota: "256",
    username: USER,
    password: secret,
    port: "SAME",
    indexerStorageMode: "forestdb",
  });
  await untilAnswered("the published address of the query service", () =>
    post(
      port,
      "node/controller/setupAlternateAddresses/external",
      { hostname: "127.0.0.1", n1ql: String(queryPort) },
      "PUT",
    ),
  );
  await untilAnswered("the bucket", () =>
    post(port, "pools/default/buckets", { name: BUCKET, ramQuota: "128", replicaNumber: "0" }),
  );
  await untilAnswered("the first documents", () =>
    ask(
      `UPSERT INTO _default (KEY k, VALUE v) SELECT TO_STRING(i) AS k, {"i": i, "note": REPEAT("n", 100)} AS v FROM ARRAY_RANGE(0, ${DOCUMENTS}) AS i`,
    ),
  );
  await untilAnswered("the index", () => ask("CREATE PRIMARY INDEX IF NOT EXISTS ON _default"));
  await ask('UPSERT INTO _default (KEY, VALUE) VALUES ("large", {"large": REPEAT("n", 15000000)})');
  return { port, ask };
}

/** An UPDATE without rows that takes the server about a millisecond for each document. */
const slowUpdate = (mark: number): string =>
  `UPDATE _default SET mark = ${mark} WHERE i >= 0 AND ARRAY_SUM(ARRAY_RANGE(0, 20000 + i)) > 0`;

const lookup = dnsLookup as unknown as LookupFunction;

function callContext(signal?: AbortSignal, ms = 120_000): CallContext {
  return {
    deadline: Date.now() + ms,
    signal: signal ?? AbortSignal.timeout(ms),
    env: { get: () => undefined },
    socketEgress: { lookup: () => lookup },
  };
}

const sourceOf = (answer: ExecuteAnswer): ResultSource => answer.results[0] as ResultSource;

/** One page of the answer's result, at most `maxRows` rows of it. */
function pageOf(answer: ExecuteAnswer, maxRows = Number.MAX_SAFE_INTEGER): Promise<Page> {
  return pumpPage(
    sourceOf(answer),
    { maxRows, maxBytes: PAGE_MAX_BYTES, batchMaxBytes: BATCH_MAX_BYTES },
    callContext(),
  );
}

/** Reads every row, hands each batch to `take` and keeps none, and answers how many there were. */
async function readToEnd(source: ResultSource, take: (rows: readonly (readonly unknown[])[]) => void): Promise<number> {
  let count = 0;
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- one batch at a time, as the host pulls.
    done = await source.next({ maxRows: 10_000, maxBytes: BATCH_MAX_BYTES, measure: () => 1_000 }).then((batch) => {
      take(batch.rows);
      count += batch.rows.length;
      return batch.done;
    });
  }
  return count;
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

async function checks({ port, ask }: Cluster): Promise<void> {
  const provider = serve(record);
  const openSession = () =>
    provider.open({
      ...callContext(),
      engine: "couchbase",
      connectionId: "live-large-result",
      connection: { host: "127.0.0.1", port, user: USER, password: secret, database: BUCKET },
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
  const execute = (statement: string, ctx = callContext(), session = handle) =>
    provider.console.execute(session, { statement, page: { unlimited: true } }, ctx);
  const active = async (): Promise<number> => {
    const rows = await ask(
      'SELECT COUNT(*) AS running FROM system:active_requests WHERE statement NOT LIKE "%active_requests%"',
    );
    return Number(rows[0]?.running);
  };
  /**
   * Fails unless the server runs none of this check's statements within two seconds. The package ends a read by closing
   * its connection, which the server sees a moment later: 15 of 450 reads were still listed when it was asked at once,
   * and the last of them was gone after 13 ms.
   */
  const nothingRuns = async (): Promise<void> => {
    // oxlint-disable-next-line no-await-in-loop -- the server is asked again until it has ended them.
    for (const since = performance.now(); (await active()) !== 0;) {
      must(performance.now() - since < 2_000, "the server still runs a statement after two seconds");
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await sleep(20);
    }
  };
  const written = async (mark: number): Promise<number> =>
    Number((await ask(`SELECT COUNT(*) AS found FROM _default WHERE mark = ${mark}`))[0]?.found);

  await pageOf(await execute("SELECT 1 AS one"));
  collectGarbage();
  const atStart = process.memoryUsage.rss();
  /** The most this process grew over its start, in MiB, since the last case began. */
  let growth = 0;
  const watch = setInterval(() => {
    growth = Math.max(growth, Math.round((process.memoryUsage.rss() - atStart) / 1_048_576));
  }, 20);

  const cases: [string, () => Promise<string | void>][] = [
    [
      "every row of 250 MB, once and in its order, and their count",
      async () => {
        const source = sourceOf(await execute(ordered(ROWS)));
        let next = 0;
        const rows = await readToEnd(source, (batch) => {
          for (const [id, note] of batch) {
            must(id === next && String(note).length === 960, `row ${next} is ${String(id)}`);
            next += 1;
          }
        });
        same("the rows", rows, ROWS);
        same("the close", await source.close(), { rowCount: ROWS });
      },
    ],
    [
      "a page of 500 rows, and its statement ended",
      async () => {
        const page = await pageOf(await execute(ordered(ROWS)), 500);
        same("the page's end", page.end, "row-limit");
        same("its last row", page.rows.at(-1)?.[0], 499);
        await nothingRuns();
      },
    ],
    [
      "a page of 32 MiB",
      async () => {
        const page = await pageOf(await execute(ordered(ROWS)));
        same("the page's end", page.end, "byte-limit");
        return `${page.rows.length} rows`;
      },
    ],
    [
      "a result closed before its first read, and one whose call is given up while it computes",
      async () => {
        await sourceOf(await execute(ordered(ROWS))).close();
        await nothingRuns();
        const call = new AbortController();
        const computing = failureOf(
          execute(
            'SELECT {"n": COUNT(*)} AS counted FROM ARRAY_RANGE(0, 30000) AS a UNNEST ARRAY_RANGE(0, 30000) AS b',
            callContext(call.signal),
          ),
        );
        while ((await active()) === 0) await sleep(20);
        call.abort();
        must((await computing).includes("cancelled"), "the call does not say that it was cancelled");
      },
    ],
    [
      "a document of 15 MB",
      async () => {
        const source = sourceOf(await execute('SELECT d.large FROM _default AS d USE KEYS "large"'));
        const pull = { maxRows: 10, maxBytes: BATCH_MAX_BYTES, measure: () => 1, readsNextRowBytes: true } as const;
        same("the first batch", await source.next(pull), { rows: [], done: false, nextRowBytes: PAGE_MAX_BYTES });
        same("its length", String((await source.next(pull)).rows[0]?.[0]).length, 15_000_000);
        await source.close();
      },
    ],
    [
      "a row of 50 MB is refused with what to select instead",
      async () => {
        const part = 'REPEAT("n", 10000000)';
        const failure = await failureOf(execute(`SELECT [${Array(5).fill(part).join(", ")}] AS a`).then(pageOf));
        must(failure.startsWith("One row of the result is larger than 32 MiB"), failure.slice(0, 300));
      },
    ],
    [
      "a statement that fails in the middle of its rows",
      async () => {
        const statement =
          'SELECT i AS id, REPEAT("n", 100) AS note, CASE WHEN i = 20000 THEN ABORT("boom") ELSE 0 END AS a FROM ARRAY_RANGE(0, 40000) AS i';
        const source = sourceOf(await execute(statement));
        let rows = 0;
        const failure = await failureOf(readToEnd(source, (batch) => (rows += batch.length)));
        must(rows > 0 && rows <= 20_000 && failure.includes("boom"), `${rows} rows, then: ${failure.slice(0, 300)}`);
        same("the next pull", await failureOf(readToEnd(source, () => {})), failure);
        return `${rows} rows before it`;
      },
    ],
    [
      "a write of 20,000 documents whose page is full after ten rows",
      async () => {
        const source = sourceOf(await execute("UPDATE _default SET mark = 1 WHERE i >= 0 RETURNING META().id, note"));
        same("it runs to its end", source.runsWhole, true);
        same("a page", (await source.next({ maxRows: 10, maxBytes: 1e6, measure: () => 1 })).rows.length, 10);
        same("the close", await source.close(), { rowCount: DOCUMENTS });
        same("the documents written", await written(1), DOCUMENTS);
      },
    ],
    [
      "one whose call is given up while its rows wait",
      async () => {
        const call = new AbortController();
        const statement = "UPDATE _default SET mark = 2 WHERE i >= 0 RETURNING META().id, note";
        const source = sourceOf(await execute(statement, callContext(call.signal)));
        call.abort();
        const failure = await failureOf(readToEnd(source, () => {}));
        must(failure.includes("The statement ran to its end"), failure.slice(0, 300));
        same("the documents written", await written(2), DOCUMENTS);
      },
    ],
    [
      "one with a row of 1,100,000 numbers, which is told once all of them are written",
      async () => {
        await ask('UPSERT INTO _default (KEY, VALUE) VALUES ("many", {"i": 1, "list": ARRAY_RANGE(0, 1100000)})');
        const update = "UPDATE _default SET mark = 4 WHERE i >= 0 RETURNING META().id, note, list";
        const failure = await failureOf(execute(update).then((answer) => readToEnd(sourceOf(answer), () => {})));
        const marked = await written(4);
        await ask('DELETE FROM _default USE KEYS "many"');
        must(failure.includes("values in one row") && failure.includes("ran to its end"), failure.slice(0, 500));
        same("the documents written", marked, DOCUMENTS + 1);
      },
    ],
    [
      "a query and a write that Cancel Request ends on the server are not whole",
      async () => {
        const stopped = 'Couchbase ended the statement with the status "stopped"';
        const partly = "may have done a part of its work";
        const cancel = (word: string) =>
          ask(`DELETE FROM system:active_requests WHERE statement LIKE "${word}%" AND state = "running"`);
        const query = sourceOf(await execute(ordered(ROWS)));
        await cancel("SELECT a * 1000");
        const queried = await failureOf(readToEnd(query, () => {}));
        must(queried.startsWith(stopped) && !queried.includes(partly), queried.slice(0, 300));
        const update = sourceOf(await execute("UPDATE _default SET mark = 5 WHERE i >= 0 RETURNING META().id, note"));
        await cancel("UPDATE");
        const updated = await failureOf(readToEnd(update, () => {}));
        must(updated.startsWith(stopped) && updated.includes(partly), updated.slice(0, 300));
        const slow = failureOf(execute(slowUpdate(6)));
        while ((await active()) === 0) await sleep(20);
        await sleep(1_000);
        await cancel("UPDATE");
        must((await slow).startsWith(stopped), (await slow).slice(0, 300));
        return `${await written(5)} and ${await written(6)} of ${DOCUMENTS} documents written`;
      },
    ],
    [
      "a write that stood in line for three of its six seconds is ended by the server, not cut",
      async () => {
        const waiting = await Promise.all(Array.from({ length: 8 }, () => execute(ordered(ROWS))));
        const started = performance.now();
        const write = failureOf(execute(slowUpdate(7), callContext(undefined, 6_000)));
        await sleep(3_000);
        await sourceOf(waiting[0]!).close();
        const failure = await write;
        const took = performance.now() - started;
        await Promise.all(waiting.slice(1).map((answer) => sourceOf(answer).close()));
        // Its own words, with the limit it was given.
        const limit = Number(/Timeout ([\d.]+)s exceeded/.exec(failure)?.[1]);
        must(limit > 2 && limit <= 3, failure.slice(0, 300));
        must(took < 7_500, `it took ${took} ms`);
      },
    ],
    [
      "one whose session closes while its rows wait",
      async () => {
        const session = (await openSession()).handle;
        await execute("UPDATE _default SET mark = 3 WHERE i >= 0 RETURNING META().id, note", callContext(), session);
        await provider.close(session, callContext());
        same("the documents written", await written(3), DOCUMENTS);
      },
    ],
    [
      "ten results at once, and a read of the tree beside them",
      async () => {
        const answers = Array.from({ length: 10 }, () => execute(ordered(ROWS)));
        // Eight hold the sockets of the session's statements, and two stand in line for one.
        await Promise.all(answers.slice(0, 8));
        same("what runs", await active(), 8);
        const tree = await provider.objects?.tree?.(handle, { action: "containers" }, callContext());
        must(JSON.stringify(tree).includes(BUCKET), "the tree does not list the bucket");
        for (const answer of answers) {
          // oxlint-disable-next-line no-await-in-loop -- one page after the other, as each lets go of its socket.
          same("a page", (await pageOf(await answer, 10)).rows.length, 10);
        }
      },
    ],
    [
      "ten results read to their ends at once",
      async () => {
        const read = async (): Promise<number> => {
          const source = sourceOf(await execute(ordered(50_000)));
          const rows = await readToEnd(source, () => {});
          await source.close();
          return rows;
        };
        same("the rows", await Promise.all(Array.from({ length: 10 }, read)), Array(10).fill(50_000));
      },
    ],
    [
      "the close of a session ends its reads",
      async () => {
        const session = (await openSession()).handle;
        const waiting = sourceOf(await execute(ordered(ROWS), callContext(), session));
        await provider.close(session, callContext());
        await nothingRuns();
        must((await failureOf(readToEnd(waiting, () => {}))).includes("closed"), "its next pull does not say so");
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
      same(`${name}: the next statement`, (await pageOf(await execute("SELECT 7 AS n"))).rows, [[7]]);
      console.log(`ok ${name}${said === undefined ? "" : ` (${said})`}, in ${took} ms, grown by ${growth} MiB`);
      must(growth <= GROWTH_MAX_MIB, `${name}: the process grew by over ${GROWTH_MAX_MIB} MiB`);
    }
  } catch (error) {
    // Told before the close, which may wait for a statement that writes.
    console.error("FAIL", error);
    throw error;
  } finally {
    clearInterval(watch);
    await provider.close(handle, callContext());
  }
}

async function main(): Promise<void> {
  try {
    const cluster = await startCluster();
    console.log(`Couchbase container ${CONTAINER} started on 127.0.0.1:${cluster.port}`);
    await checks(cluster);
    console.log("PASS live Couchbase large-result check");
  } catch (error) {
    console.error("FAIL live Couchbase large-result check");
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
