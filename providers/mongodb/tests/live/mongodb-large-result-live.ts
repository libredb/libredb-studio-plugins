/**
 * Live MongoDB check: a result of a million documents, or of the values a `distinct` answers in one reply, is read as
 * its rows are asked for and never stands in memory whole, a document of very many small ones is shown as text, and a
 * pipeline that writes has written everything by its first reply.
 *
 * tests/integration/rows-as-asked.test.ts counts the documents taken from a stand-in's cursor. This script drives the
 * same calls, the package's served record and the SDK's own pump, against a real MongoDB, which decides itself what a
 * reply holds and when `$out` and `$merge` write. For each case it checks the rows, that the server holds no open
 * cursor afterwards and that the session answers its next command; and over all of them that the process never held
 * the result.
 *
 * It is NOT in `bun scripts/run-tests.ts`: the runner excludes `tests/live/` by name (`EXCLUDED` in
 * `scripts/runner/discover.ts`).
 * CI runs it in the "MongoDB live checks" job of .github/workflows/live-checks.yml, under Bun and then under Node
 * through `bun build --target=node`, there with an old space of 96 MiB, which a million documents held at once do not
 * fit. It needs Docker and nothing else, from providers/mongodb:
 *
 *   bun run live:large-result
 *
 * The container publishes on a loopback port Docker picks, runs under `--memory 1g` and one CPU, and its name carries a
 * per-run suffix. `LIBREDB_LIVE_MONGO_CONTAINER_PREFIX` replaces the name's prefix for a local run, and
 * `LIBREDB_LIVE_MONGO_IMAGE` the image. The password is drawn for each run.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  BATCH_MAX_BYTES,
  type CallContext,
  defineProvider,
  envReader,
  type ExecuteAnswer,
  PAGE_MAX_BYTES,
  type PumpedRows,
  pumpRows,
  type ResultSource,
} from "@libredb/provider-sdk/calls";
import { serve } from "@libredb/provider-sdk/testing";
import { MongoClient } from "mongodb";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { MONGODB_FUNCTIONS } from "../../src/functions";
import { mongodbProviderImpl } from "../../src/provider";
import { EDITOR, openContext } from "../helpers/served";

const IMAGE = process.env.LIBREDB_LIVE_MONGO_IMAGE ?? "mongo:8.0";
const CONTAINER = `${process.env.LIBREDB_LIVE_MONGO_CONTAINER_PREFIX ?? "libredb-live-large-result-mongo"}-${randomBytes(4).toString("hex")}`;
/** A fresh password for each run: the check starts its own container. */
const secret = randomBytes(16).toString("hex");

const DOCUMENTS = 1_000_000;
/** The documents in the list of one document, and the ids in one reply of a `distinct`: near the 16 MiB each may take. */
const LISTED = 700_000;
/** The most this process may grow over its start in one case. */
const GROWTH_MAX_MIB = 600;

type Stage = Record<string, unknown>;

/** `count` documents for each document of a pipeline, `n` counted from 0. */
function numbered(count: number): Stage[] {
  const thousands = Math.ceil(count / 1_000);
  return [
    { $set: { high: { $range: [0, thousands] } } },
    { $unwind: "$high" },
    { $set: { low: { $range: [0, 1_000] } } },
    { $unwind: "$low" },
    { $set: { n: { $add: [{ $multiply: ["$high", 1_000] }, "$low"] } } },
  ];
}

const aggregate = (collection: string, pipeline: Stage[]) => ({ collection, operation: "aggregate", pipeline });

/** One docker command, `env` added to its own environment: a password is handed there, never on the command line. */
function docker(args: string[], env: Record<string, string> = {}): string {
  return execFileSync("docker", args, {
    encoding: "utf8",
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The host port Docker published for the container's 27017, from `docker port`'s `127.0.0.1:49153`. */
function publishedPort(): number {
  const binding = docker(["port", CONTAINER, "27017/tcp"]).trim().split("\n")[0] ?? "";
  const port = Number(binding.slice(binding.lastIndexOf(":") + 1));
  if (!Number.isInteger(port) || port <= 0) throw new Error(`Docker published no port for ${CONTAINER}: "${binding}"`);
  return port;
}

function startMongo(): number {
  const run = ["run", "-d", "--rm", "--name", CONTAINER, "--memory", "1g", "--cpus", "1"];
  const user = ["-e", "MONGO_INITDB_ROOT_USERNAME=root", "-e", "MONGO_INITDB_ROOT_PASSWORD"];
  docker([...run, ...user, "-p", "127.0.0.1::27017", IMAGE], { MONGO_INITDB_ROOT_PASSWORD: secret });
  return publishedPort();
}

function callContext(): CallContext {
  return {
    deadline: Date.now() + 120_000,
    signal: AbortSignal.timeout(120_000),
    env: envReader([], () => undefined),
  };
}

/** Fails the check unless `seen` and `expected` are the same JSON. */
function same(what: string, seen: unknown, expected: unknown): void {
  const [got, wanted] = [JSON.stringify(seen), JSON.stringify(expected)];
  if (got !== wanted) throw new Error(`${what}: ${got}, not ${wanted}`);
}

/** What was read of a result: how many rows, the columns it answered first and the ones rows brought, its last row. */
interface Seen extends Pick<PumpedRows, "rows" | "end"> {
  readonly columns: readonly string[];
  readonly brought: readonly string[];
  readonly last: readonly unknown[] | undefined;
  /** The count the source said, as it answered or as it closed. */
  readonly count: number | undefined;
  /** What it warned of as it closed. */
  readonly warnings: readonly string[];
}

const namesOf = (columns: ResultSource["columns"] = []): string[] => columns.map(({ name }) => name);

/**
 * The rows of the answer's result, as many as `maxBytes` holds. The pump hands them on and nobody keeps them, so what
 * the process grows by is the package's.
 */
async function read(answer: ExecuteAnswer, maxBytes = Number.MAX_SAFE_INTEGER): Promise<Seen> {
  const source = answer.results[0] as ResultSource;
  let last: readonly unknown[] | undefined;
  const limits = { maxRows: Number.MAX_SAFE_INTEGER, maxBytes, batchMaxBytes: BATCH_MAX_BYTES };
  const { rows, end, newColumns, sourceEnd } = await pumpRows(source, limits, callContext(), (batch) => {
    last = batch.at(-1);
  });
  return {
    rows,
    end,
    columns: namesOf(source.columns),
    brought: namesOf(newColumns),
    last,
    count: source.rowCount ?? sourceEnd?.rowCount,
    warnings: (sourceEnd?.warnings ?? []).map(({ message }) => message),
  };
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

/** The package's record, served, and a session of it on the server, once that accepts one. */
async function openSession(port: number) {
  const provider = serve(defineProvider(manifest, mongodbProviderImpl(), MONGODB_FUNCTIONS));
  const connection = { host: "127.0.0.1", port, user: "root", password: secret, database: "live", authSource: "admin" };
  let lastError: unknown;
  for (let i = 0; i < 60; i++) {
    try {
      const context = { ...openContext(connection, EDITOR, callContext()), statementTimeoutMs: 2_000 };
      // oxlint-disable-next-line no-await-in-loop -- the server is polled until it accepts a session.
      return { provider, handle: (await provider.open(context)).handle };
    } catch (error) {
      lastError = error;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await sleep(1000);
    }
  }
  throw new Error(`the live MongoDB container accepted no session: ${lastError}`);
}

async function checks(port: number): Promise<void> {
  const { provider, handle } = await openSession(port);
  /** Runs `command` with the page Studio asks for where a person sets none, which the package leaves to it. */
  const execute = (command: object): Promise<ExecuteAnswer> =>
    provider.console.execute(
      handle,
      { statement: JSON.stringify(command), page: { limit: 501, offset: 0 } },
      callContext(),
    );
  const countOf = async (collection: string) =>
    (await read(await execute({ collection, operation: "count" }))).last?.[0];
  const watcher = new MongoClient(`mongodb://root:${secret}@127.0.0.1:${port}/admin`);
  /** The cursors the server holds open: one the package left would be there. */
  const openCursors = async () => (await watcher.db().admin().serverStatus()).metrics.cursor.open.total;

  await execute({ collection: "seed", operation: "insertOne", documents: [{ _id: 0 }] });
  const body = "x".repeat(200);
  await execute(aggregate("seed", [...numbered(DOCUMENTS), { $project: { _id: "$n", n: 1, body } }, { $out: "big" }]));
  same("the documents seeded", await countOf("big"), DOCUMENTS);
  const base64 = randomBytes(262_144).toString("base64");
  await execute({
    collection: "files",
    operation: "insertOne",
    documents: [{ _id: 1, data: { $binary: { base64, subType: "00" } } }],
  });

  const list = { $map: { input: { $range: [0, LISTED] }, in: { 34: 1 } } };
  await execute(aggregate("seed", [{ $project: { list, note: "beside it" } }, { $out: "lists" }]));

  // Written without one, each document is given an id of its own by the server.
  await execute(aggregate("big", [{ $limit: LISTED }, { $project: { _id: 0, n: 1 } }, { $out: "people" }]));

  const atStart = process.memoryUsage.rss();
  /** The most this process grew over its start, in MiB, since the last case began. */
  let growth = 0;
  const grown = () => Math.max(growth, Math.round((process.memoryUsage.rss() - atStart) / 1_048_576));
  const watch = setInterval(() => {
    growth = grown();
  }, 20);

  const inOrder = aggregate("big", [{ $sort: { _id: 1 } }]);
  /** The stages after which only the document `n` has the member `name`. */
  const only = (name: string, n: number) => ({ [name]: { $cond: [{ $eq: ["$_id", n] }, "here", "$$REMOVE"] } });
  const dividedBy = (n: number) => [
    { $sort: { _id: 1 } },
    { $project: { x: { $divide: [1, { $subtract: [n, "$n"] }] } } },
  ];
  const cases: [string, () => Promise<unknown>][] = [
    [
      "a page of a million documents ends where its bytes do",
      async () => {
        const page = await read(await execute(inOrder), PAGE_MAX_BYTES);
        same("its end", [page.end, page.count], ["byte-limit", undefined]);
        same("its last row", page.last?.[0], page.rows - 1);
        return `${page.rows} rows`;
      },
    ],
    [
      "a million documents are read to their end, and none of them is held",
      async () => {
        const all = await read(await execute(inOrder));
        same("the rows", [all.end, all.rows, all.count], ["done", DOCUMENTS, DOCUMENTS]);
        same("the last one", all.last?.[0], DOCUMENTS - 1);
      },
    ],
    ...[{ $out: "copied" }, { $merge: { into: "merged" } }].map((stage): [string, () => Promise<unknown>] => [
      `a pipeline that ends in ${Object.keys(stage)[0]} has written a million documents once it is answered`,
      async () => {
        const answer = await execute(aggregate("big", [stage]));
        same("the documents written", await countOf("$out" in stage ? "copied" : "merged"), DOCUMENTS);
        same("the rows", (await read(answer)).rows, 0);
      },
    ]),
    [
      "a find answers as many documents as its own limit says",
      async () => {
        const options = { limit: 100_000, sort: { _id: 1 } };
        const all = await read(await execute({ collection: "big", operation: "find", options }));
        same("the rows", [all.rows, all.count, all.last?.[0]], [100_000, 100_000, 99_999]);
      },
    ],
    [
      "a key of an early document is a column from the start, and a late document adds its own",
      async () => {
        const pipeline = [{ $sort: { _id: 1 } }, { $project: { n: 1, ...only("early", 3), ...only("late", 700_000) } }];
        const { columns, brought, rows, last } = await read(await execute(aggregate("big", pipeline)));
        same("the columns", [columns, brought], [["_id", "n", "early"], ["late"]]);
        same("the rows", [rows, last?.length], [DOCUMENTS, 4]);
      },
    ],
    [
      "a thousand documents with a binary value of 256 KiB are the rows they are",
      async () => {
        const all = await read(await execute(aggregate("files", [...numbered(1_000), { $project: { data: 1 } }])));
        same("the rows", [all.rows, all.last], [1_000, [1, "<Binary: 262144 bytes>"]]);
      },
    ],
    ...["find", "findOne"].map((operation): [string, () => Promise<unknown>] => [
      `a document of ${LISTED} documents shows them as their text, by ${operation}`,
      async () => {
        const { rows, last, warnings } = await read(await execute({ collection: "lists", operation }));
        same("the row", [rows, last?.[0], last?.[2]], [1, 0, "beside it"]);
        if (last?.[1] !== `[${Array(LISTED).fill('{"34":1}').join(",")}]`) throw new Error("the text is another one");
        same("the columns it names", [warnings.length, warnings[0]?.includes('column "list"')], [1, true]);
      },
    ]),
    [
      `a distinct answers ${LISTED} ids`,
      async () => {
        const { rows, count, columns, last } = await read(
          await execute({ collection: "people", operation: "distinct", field: "_id" }),
        );
        same("the rows", [rows, count, columns], [LISTED, LISTED, ["_id"]]);
        same("whether the last is an id", /^[0-9a-f]{24}$/.test(String(last?.[0])), true);
      },
    ],
    [
      "a failure is the command's own, or that of the read that meets it",
      async () => {
        const [early, late] = [aggregate("big", dividedBy(300)), aggregate("big", dividedBy(700_000))];
        const answer = await execute(late);
        for (const message of [await failureOf(() => execute(early)), await failureOf(() => read(answer))]) {
          if (!message.includes("divide by zero")) throw new Error(message);
        }
      },
    ],
  ];
  try {
    for (const [name, run] of cases) {
      const started = performance.now();
      growth = 0;
      // oxlint-disable-next-line no-await-in-loop -- one case at a time, so the next one shows what it left.
      const said = await run();
      growth = grown();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      same(`${name}: the cursors left open`, await openCursors(), 0);
      const took = Math.round(performance.now() - started);
      console.log(`ok ${name}${said === undefined ? "" : ` (${said})`}, in ${took} ms, grown by ${growth} MiB`);
      if (growth > GROWTH_MAX_MIB) throw new Error(`${name}: the process grew by over ${GROWTH_MAX_MIB} MiB`);
    }
  } finally {
    clearInterval(watch);
    await watcher.close();
    await provider.close(handle, callContext());
  }
}

async function main(): Promise<void> {
  try {
    const port = startMongo();
    console.log(`MongoDB container ${CONTAINER} (${IMAGE}) started on 127.0.0.1:${port}`);
    await checks(port);
    console.log("PASS live MongoDB large-result check");
  } catch (error) {
    console.error("FAIL live MongoDB large-result check");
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
