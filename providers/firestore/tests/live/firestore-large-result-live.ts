/**
 * Live Firestore check, against Google's emulator: documents are read as they are asked for, and a large result never
 * stands in memory whole.
 *
 * tests/integration/documents-as-asked.test.ts drives the same calls against a server that writes what the test says.
 * This script drives the package's served record and the SDK's own pump against the emulator, which decides itself how
 * an answer is written and sent. For each case it checks the rows, and that this process never held the result; and at
 * the end that a server which goes away halfway leaves a failed result.
 *
 * It is NOT in `bun scripts/run-tests.ts`: the runner excludes `tests/live/` by name (`EXCLUDED` in
 * `scripts/runner/discover.ts`).
 * CI runs it in the "Firestore live checks" job of .github/workflows/live-checks.yml, under Bun and then under Node
 * through `bun build --target=node`, there with an old space of 96 MiB. It needs Docker and nothing else, from
 * providers/firestore:
 *
 *   bun run live:large-result
 *
 * The container publishes on a loopback port Docker picks, runs under `--memory 2g` and two CPUs, and its name carries a
 * per-run suffix. `LIBREDB_LIVE_FIRESTORE_CONTAINER_PREFIX` replaces the name's prefix for a local run, and
 * `LIBREDB_LIVE_FIRESTORE_IMAGE` the image. The emulator has no credential.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns";
import {
  BATCH_MAX_BYTES,
  type CallContext,
  defineProvider,
  envReader,
  type ExecuteAnswer,
  pumpRows,
  type ResultSource,
} from "@libredb/provider-sdk/calls";
import type { EnvDeclaration } from "@libredb/provider-sdk/manifest";
import { serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { FIRESTORE_FUNCTIONS } from "../../src/functions";
import { firestoreProviderImpl } from "../../src/provider";
import { EDITOR, openContext } from "../helpers/served";

/** The emulator the captures under tests/fixtures/firestore were taken from. */
const IMAGE =
  process.env.LIBREDB_LIVE_FIRESTORE_IMAGE ??
  "gcr.io/google.com/cloudsdktool/google-cloud-cli:587.0.0-emulators@sha256:8d8573471c489a409f03891d2c24d177fa531276184f7002b9a2d853d1b3ed54";
const CONTAINER = `${process.env.LIBREDB_LIVE_FIRESTORE_CONTAINER_PREFIX ?? "libredb-live-large-result-firestore"}-${randomBytes(4).toString("hex")}`;
const PROJECT = "demo-libredb";
const ROOT = `projects/${PROJECT}/databases/(default)/documents`;

const MIDDLE = { collection: "middle", documents: 1_000, chars: 60_000, perCommit: 100 };
/** As long as the emulator takes one: 1 MiB with its name and its other field. */
const LARGE = { collection: "large", documents: 65, chars: 1_048_000, perCommit: 5 };
/** The nulls in the list of one document, each a value of one byte. */
const LISTED = 800_000;
/** The most this process may grow over its start in one case. */
const GROWTH_MAX_MIB = 400;

const docker = (args: string[]): string =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The host port Docker published for the container's 8080, from `docker port`'s `127.0.0.1:49153`. */
function startEmulator(): number {
  const start = ["gcloud", "emulators", "firestore", "start", "--host-port=0.0.0.0:8080", `--project=${PROJECT}`];
  // The emulator makes an answer whole before it sends it, and Java alone would give it a quarter of the memory.
  const bounds = ["--memory", "2g", "--cpus", "2", "-e", "JAVA_TOOL_OPTIONS=-XX:MaxRAMPercentage=75"];
  docker(["run", "-d", "--rm", "--name", CONTAINER, ...bounds, "-p", "127.0.0.1::8080", IMAGE, ...start]);
  const binding = docker(["port", CONTAINER, "8080/tcp"]).trim().split("\n")[0] ?? "";
  const port = Number(binding.slice(binding.lastIndexOf(":") + 1));
  if (!Number.isInteger(port) || port <= 0) throw new Error(`Docker published no port for ${CONTAINER}: "${binding}"`);
  return port;
}

function callContext(port: number): CallContext {
  return {
    deadline: Date.now() + 120_000,
    signal: AbortSignal.timeout(120_000),
    env: envReader(manifest.runtime.env as readonly EnvDeclaration[], (name) =>
      name === "FIRESTORE_EMULATOR_HOST" ? `127.0.0.1:${port}` : undefined,
    ),
    socketEgress: { lookup: () => lookup },
  };
}

/** Fails the check unless `seen` and `expected` are the same JSON. */
function same(what: string, seen: unknown, expected: unknown): void {
  const [got, wanted] = [JSON.stringify(seen), JSON.stringify(expected)];
  if (got !== wanted) throw new Error(`${what}: ${got}, not ${wanted}`);
}

async function commit(port: number, writes: readonly object[]): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${port}/v1/${ROOT}:commit`, {
    method: "POST",
    headers: { authorization: "Bearer owner", "content-type": "application/json" },
    body: JSON.stringify({ writes }),
  });
  const said = await response.text();
  if (!response.ok) throw new Error(`the emulator refused a write: ${said.slice(0, 300)}`);
}

const idOf = (at: number): string => String(at).padStart(4, "0");
const write = (path: string, fields: object) => ({ update: { name: `${ROOT}/${path}`, fields } });

/** Letters of one, two and four bytes, so that an answer is cut inside of one. */
const textOf = (chars: number): string => "lorem \u0131\u{1F30A} ".repeat(Math.ceil(chars / 13)).slice(0, chars - 1);

async function seed(port: number): Promise<void> {
  for (const { collection, documents, chars, perCommit } of [MIDDLE, LARGE]) {
    // Of so many bytes, not letters: the emulator bounds a document by its bytes.
    const stringValue = Buffer.from(textOf(chars))
      .subarray(0, chars)
      .toString("utf8")
      .replace(/\ufffd+$/, "");
    for (let from = 0; from < documents; from += perCommit) {
      const ids = Array.from({ length: Math.min(perCommit, documents - from) }, (_, at) => from + at);
      const writes = ids.map((n) =>
        write(`${collection}/${idOf(n)}`, { n: { integerValue: String(n) }, body: { stringValue } }),
      );
      // oxlint-disable-next-line no-await-in-loop -- one commit at a time, each of up to 6 MB.
      await commit(port, writes);
    }
  }
  const values = Array(LISTED).fill({ nullValue: null });
  await commit(port, [write("listed/one", { list: { arrayValue: { values } } }), write("small/a", {})]);
}

/** The package's record, served, and a session of it on the emulator, once that answers. */
async function openSession(port: number) {
  const provider = serve(defineProvider(manifest, firestoreProviderImpl(), FIRESTORE_FUNCTIONS));
  const context = () => openContext({ connection: { database: PROJECT }, policy: EDITOR }, callContext(port));
  let lastError: unknown;
  for (let i = 0; i < 90; i++) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- the emulator is polled until it accepts a session.
      return { provider, handle: (await provider.open({ ...context(), ...callContext(port) })).handle };
    } catch (error) {
      lastError = error;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await sleep(1000);
    }
  }
  throw new Error(`the emulator accepted no session: ${String(lastError)}`);
}

/** What was read of a result. The pump hands its rows on and nobody keeps them, so what this process grows by is the package's. */
async function read(port: number, answer: ExecuteAnswer) {
  const source = answer.results[0] as ResultSource;
  const places: unknown[] = [];
  let last: readonly unknown[] | undefined;
  let chars = 0;
  const limits = {
    maxRows: Number.MAX_SAFE_INTEGER,
    maxBytes: Number.MAX_SAFE_INTEGER,
    batchMaxBytes: BATCH_MAX_BYTES,
  };
  const { rows, end, sourceEnd } = await pumpRows(source, limits, callContext(port), (batch) => {
    for (const row of batch) {
      places.push(row[0]);
      last = row;
      for (const cell of row) if (typeof cell === "string") chars += cell.length;
    }
  });
  const count = source.rowCount ?? sourceEnd?.rowCount;
  return { rows, end, count, places, last, chars, warnings: (sourceEnd?.warnings ?? []).map(({ message }) => message) };
}

async function checks(port: number): Promise<void> {
  const { provider, handle } = await openSession(port);
  await seed(port);
  const execute = (statement: string): Promise<ExecuteAnswer> =>
    provider.console.execute(handle, { statement, page: { limit: 1_000, offset: 0 } }, callContext(port));
  const all = ({ collection }: typeof MIDDLE) => `db.collection("${collection}").limit(1000).get()`;
  const placesOf = ({ collection, documents }: typeof MIDDLE) =>
    Array.from({ length: documents }, (_, at) => `${collection}/${idOf(at)}`);
  const readsAll = async (kind: typeof MIDDLE) => {
    const seen = await read(port, await execute(all(kind)));
    same("the rows", [seen.end, seen.rows, seen.count, seen.warnings], ["done", kind.documents, kind.documents, []]);
    same("their order", seen.places, placesOf(kind));
    if (seen.chars < kind.documents * kind.chars * 0.5) throw new Error(`only ${seen.chars} characters were read`);
  };

  const atStart = process.memoryUsage.rss();
  let growth = 0;
  const grown = () => Math.max(growth, Math.round((process.memoryUsage.rss() - atStart) / 1_048_576));
  const watch = setInterval(() => {
    growth = grown();
  }, 20);

  const cases: [string, () => Promise<unknown>][] = [
    ["1,000 documents of 60 KB are read to their end", () => readsAll(MIDDLE)],
    ["65 documents of 1 MiB are read to their end", () => readsAll(LARGE)],
    [
      "ten results wait at once, another statement goes on, and each is then read to its end",
      async () => {
        // 12 MB each: the emulator holds what is not read of an answer, and has the memory for no more of them.
        const answers: ExecuteAnswer[] = [];
        for (let at = 0; at < 10; at += 1) {
          // oxlint-disable-next-line no-await-in-loop -- the emulator makes one answer at a time.
          answers.push(await execute('db.collection("middle").limit(200).get()'));
        }
        same("the small result", (await read(port, await execute(all({ ...MIDDLE, collection: "small" })))).rows, 1);
        for (const answer of answers) {
          // oxlint-disable-next-line no-await-in-loop -- one after the other, the others wait meanwhile.
          same("the rows", (await read(port, answer)).places, placesOf(MIDDLE).slice(0, 200));
        }
      },
    ],
    [
      "a result that is closed early says no count",
      async () => {
        const source = (await execute(all(MIDDLE))).results[0] as ResultSource;
        same("its end", await source.close(), {});
      },
    ],
    [
      "documents named in another order come in that order",
      async () => {
        const order = placesOf(LARGE).toReversed();
        const missing = [...order, "large/none"].map((path) => `db.doc("${path}")`).join(", ");
        const seen = await read(port, await execute(`db.getAll(${missing})`));
        same("the documents", seen.places, order);
        same("the count and the warnings", [seen.count, seen.warnings.length], [order.length, 1]);
      },
    ],
    [
      "documents asked for in several requests are those of one moment",
      async () => {
        const order = placesOf(MIDDLE);
        const answer = await execute(`db.getAll(${order.map((path) => `db.doc("${path}")`).join(", ")})`);
        const last = order.at(-1)!;
        await commit(port, [write(last, { n: { integerValue: "-1" } })]);
        const names = (answer.results[0] as ResultSource).columns.map(({ name }) => name);
        const seen = await read(port, answer);
        same("the documents", seen.places, order);
        same("the last one", seen.last?.[names.indexOf("n")], MIDDLE.documents - 1);
        const now = await execute(`db.doc("${last}").get()`);
        same("the last one now", (await read(port, now)).last?.at(-1), -1);
      },
    ],
    [
      `a document with a list of ${LISTED} values shows it as text`,
      async () => {
        const seen = await read(port, await execute(all({ ...MIDDLE, collection: "listed" })));
        same("the row", [seen.rows, seen.warnings.length], [1, 1]);
        if (seen.last?.[1] !== `[${Array(LISTED).fill("null").join(",")}]`) throw new Error("the text is another one");
      },
    ],
  ];
  try {
    for (const [name, run] of cases) {
      const started = performance.now();
      growth = 0;
      // oxlint-disable-next-line no-await-in-loop -- one case at a time, so the next one shows what it left.
      await run();
      growth = grown();
      console.log(`ok ${name}, in ${Math.round(performance.now() - started)} ms, grown by ${growth} MiB`);
      if (growth > GROWTH_MAX_MIB) throw new Error(`${name}: the process grew by over ${GROWTH_MAX_MIB} MiB`);
    }
    const source = (await execute(all(LARGE))).results[0] as ResultSource;
    docker(["kill", CONTAINER]);
    const failed = await read(port, { results: [source] } as unknown as ExecuteAnswer).then(
      () => undefined,
      (error: unknown) => (error as Error).message,
    );
    if (failed === undefined) throw new Error("a result whose server went away was told as whole");
    console.log(`ok a server that goes away halfway fails the result: ${failed}`);
  } finally {
    clearInterval(watch);
    await provider.close(handle, callContext(port));
  }
}

async function main(): Promise<void> {
  try {
    const port = startEmulator();
    console.log(`Firestore emulator ${CONTAINER} started on 127.0.0.1:${port}`);
    await checks(port);
    console.log("PASS live Firestore large-result check");
  } catch (error) {
    console.error("FAIL live Firestore large-result check");
    console.error(error);
    // exitCode, not process.exit(1): exit would skip the finally below and leave the container running.
    process.exitCode = 1;
  } finally {
    try {
      docker(["rm", "-f", "-v", CONTAINER]);
    } catch {
      // The last case ended it already, and Docker removes it by itself.
    }
  }
}

await main();
