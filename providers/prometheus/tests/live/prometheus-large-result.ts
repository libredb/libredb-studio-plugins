/**
 * Live Prometheus check: an answer of up to 32 MiB shows what fits a result, and nothing of the rest stands in memory.
 *
 * The listeners of tests/integration/large-answer.test.ts send what a test writes down. This script asks a real server,
 * which decides itself how it writes a million samples and in which parts it sends them. For each case it checks the
 * rows, the fields and the notices with their numbers, that the session then answers its next query, and how far the
 * process grew.
 *
 * It is NOT in `bun scripts/run-tests.ts`: the runner excludes `tests/live/` by name (`EXCLUDED` in
 * `scripts/runner/discover.ts`).
 * CI runs it in the "Prometheus live checks" job of .github/workflows/live-checks.yml, under Bun and then under Node
 * through `bun build --target=node`, there with an old space of 96 MiB, which a million samples held as objects do not
 * fit. It needs Docker and nothing else, from providers/prometheus:
 *
 *   bun run live:large-result
 *
 * One container without a credential: it holds nothing but the samples this script writes, which the image's promtool
 * makes blocks of before the server starts. Every query names its time (`@`), so its numbers do not depend on the clock.
 * The server publishes on a loopback port Docker picks, and its name carries a per-run suffix.
 * `LIBREDB_LIVE_PROMETHEUS_CONTAINER_PREFIX` replaces the name's prefix for a local run.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns";
import { chmodSync, createWriteStream, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { finished } from "node:stream/promises";
import {
  type CallContext,
  defineProvider,
  type ExecuteAnswer,
  type OpenContext,
  type ProviderImpl,
} from "@libredb/provider-sdk/calls";
import { serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { PROMETHEUS_FUNCTIONS } from "../../src/functions";
import { prometheusProviderImpl } from "../../src/provider";

const SERVER = `${process.env.LIBREDB_LIVE_PROMETHEUS_CONTAINER_PREFIX ?? "libredb-live-large-result-prometheus"}-${randomBytes(4).toString("hex")}`;
/** prom/prometheus:v3.13.3. */
const IMAGE = "prom/prometheus@sha256:6976aa8a60fec930796ce5772b8d12da7a318a5daa8d40d69c5c7819a05eeed7";

const MIB = 1_048_576;
/** The most this process may grow over its start in a case, with the garbage that was not collected yet. */
const GROWTH_MAX_MIB = 250;

const SERIES = 500;
/** A sample every 15 s for 13 hours, and one series of a sample a second. */
const SAMPLES = 13 * 240;
const LONG_SAMPLES = 1_000_000;
/** The time of the last sample of every series: the full hour before this one. */
const LAST = Math.floor(Date.now() / 3_600_000) * 3600;

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The value of a sample by its place before the last one. */
const valueAt = (series: number, back: number) => ((series * 7 + back) % 1000) / 10;

/** Writes the samples in the format promtool makes blocks of. */
async function writeSamples(file: string): Promise<void> {
  const out = createWriteStream(file);
  const write = async (lines: string[]): Promise<void> => {
    if (!out.write(lines.join(""))) await new Promise((resolve) => out.once("drain", resolve));
  };
  await write(["# TYPE load gauge\n"]);
  for (let series = 0; series < SERIES; series += 1) {
    const labels = `{host="server-${String(series).padStart(3, "0")}",job="node"}`;
    const lines = Array.from({ length: SAMPLES }, (_, at) => {
      const back = SAMPLES - 1 - at;
      return `load${labels} ${valueAt(series, back)} ${LAST - back * 15}\n`;
    });
    // oxlint-disable-next-line no-await-in-loop -- one series after the other, so the file never stands in memory.
    await write(lines);
  }
  await write(["# TYPE ticks gauge\n"]);
  for (let from = LONG_SAMPLES; from > 0; from -= 10_000) {
    const lines = Array.from({ length: 10_000 }, (_, at) => {
      const back = from - 1 - at;
      return `ticks{host="s\u0131n\u0131f"} ${back % 1000} ${LAST - back}\n`;
    });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await write(lines);
  }
  await write(["# EOF\n"]);
  out.end();
  await finished(out);
}

/** Starts the server over the samples, and answers its host port. It is ready later, see `opened`. */
function startServer(samples: string): number {
  docker([
    ...["run", "-d", "--name", SERVER, "--memory", "2g", "--cpus", "2", "-p", "127.0.0.1::9090"],
    ...["-v", `${samples}:/samples.txt:ro`, "--entrypoint", "sh", IMAGE, "-c"],
    "promtool tsdb create-blocks-from openmetrics /samples.txt /prometheus >/dev/null && " +
      "exec prometheus --config.file=/etc/prometheus/prometheus.yml --storage.tsdb.path=/prometheus " +
      "--storage.tsdb.retention.time=60d",
  ]);
  const binding = docker(["port", SERVER, "9090/tcp"]).trim().split("\n")[0] ?? "";
  const port = Number(binding.slice(binding.lastIndexOf(":") + 1));
  if (!Number.isInteger(port) || port <= 0) throw new Error(`Docker published no port for ${SERVER}: "${binding}"`);
  return port;
}

function callContext(): CallContext {
  return {
    deadline: Date.now() + 60_000,
    signal: AbortSignal.timeout(60_000),
    env: { get: () => undefined },
    socketEgress: { lookup: () => lookup },
  };
}

function openContext(port: number): OpenContext {
  return {
    ...callContext(),
    engine: "prometheus",
    connectionId: "prometheus-1",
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

const provider = serve(
  defineProvider(manifest, prometheusProviderImpl() as ProviderImpl<unknown>, PROMETHEUS_FUNCTIONS),
);

/** The session, once the server answers: promtool makes the blocks first, and the open reads the build information. */
async function opened(port: number) {
  let lastError: unknown;
  for (let i = 0; i < 240; i += 1) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- the server is polled until it answers.
      return (await provider.open(openContext(port))).handle;
    } catch (error) {
      lastError = error;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await sleep(500);
    }
  }
  throw new Error(`the live Prometheus did not answer: ${lastError}`);
}

/** What a case says of its answer: how many rows and columns, the first and the last row's first cells, the notices. */
interface Shown {
  readonly rows: number;
  readonly columns: number;
  readonly first: readonly unknown[] | undefined;
  readonly last: readonly unknown[] | undefined;
  readonly notices: readonly string[];
}

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const cut = (what: string) =>
  `Showing ${what} cells, because a matrix result is held to 250,000 cells. Use a larger step or a shorter range to see the rest.`;
/** The first cells of a row of `load`: its time, and the values of its first two series. */
const loadRow = (back: number) => [iso(LAST - back * 15), valueAt(0, back), valueAt(1, back)];

const CASES: readonly (readonly [name: string, query: string, shown: Shown])[] = [
  [
    "a vector of 500 series",
    `load @ ${LAST}`,
    {
      rows: SERIES,
      columns: 5,
      first: ["load", "server-000", "node"],
      last: ["load", "server-499", "node"],
      notices: [],
    },
  ],
  [
    "an hour of 500 series",
    `load[1h] @ ${LAST}`,
    { rows: 240, columns: SERIES + 1, first: loadRow(239), last: loadRow(0), notices: [] },
  ],
  [
    "six hours of 500 series",
    `load[6h] @ ${LAST}`,
    {
      rows: 1440,
      columns: 174,
      first: loadRow(1439),
      last: loadRow(0),
      notices: [cut("173 of 500 series and 249,120 of 720,000")],
    },
  ],
  [
    "13 hours of 500 series, 1,560,000 samples",
    `load[13h] @ ${LAST}`,
    {
      rows: SAMPLES,
      columns: 81,
      first: loadRow(SAMPLES - 1),
      last: loadRow(0),
      notices: [cut("80 of 500 series and 249,600 of 1,560,000")],
    },
  ],
  [
    "one series of a million samples, with a letter outside Latin-1 among its labels",
    `ticks[${LONG_SAMPLES}s] @ ${LAST}`,
    {
      rows: 0,
      columns: 1,
      first: undefined,
      last: undefined,
      notices: [cut("0 of 1 series and 0 of 1,000,000")],
    },
  ],
];

/** The whole result of an answer, reduced to what a case names. */
async function shownBy(answer: ExecuteAnswer): Promise<Shown> {
  const [result] = answer.results;
  if (result === undefined) throw new Error("the answer has no result");
  const { rows } = await result.next({ maxRows: 1_000_000, maxBytes: 256 * MIB, measure: () => 1 });
  await result.close();
  return {
    rows: rows.length,
    columns: result.columns.length,
    first: rows[0]?.slice(0, 3),
    last: rows.at(-1)?.slice(0, 3),
    notices: answer.warnings.map((warning) => warning.message),
  };
}

async function checks(port: number): Promise<void> {
  const handle = await opened(port);
  const execute = async (statement: string) =>
    shownBy(await provider.console.execute(handle, { statement, page: { unlimited: true } }, callContext()));
  try {
    for (const [name, query, expected] of CASES) {
      // Measured from where the case begins, so it is not charged what the one before it left.
      const atStart = process.memoryUsage.rss();
      let growth = 0;
      const look = () => {
        growth = Math.max(growth, Math.round((process.memoryUsage.rss() - atStart) / MIB));
      };
      const watch = setInterval(look, 5);
      const started = performance.now();
      try {
        // oxlint-disable-next-line no-await-in-loop -- one case at a time, so each shows its own growth.
        same(name, await execute(query), expected);
      } finally {
        look();
        clearInterval(watch);
      }
      const took = Math.round(performance.now() - started);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      same(`${name}: the next query`, (await execute("vector(7)")).rows, 1);
      console.log(`ok ${name}, in ${took} ms, grown by ${growth} MiB`);
      if (growth > GROWTH_MAX_MIB) throw new Error(`${name}: the process grew by over ${GROWTH_MAX_MIB} MiB`);
    }
  } catch (error) {
    // Told here, so that a close that fails after it does not take its place.
    console.error(error);
    throw error;
  } finally {
    await provider.close(handle, callContext());
  }
}

async function main(): Promise<void> {
  const scratch = mkdtempSync(path.join(tmpdir(), "prometheus-large-result-"));
  try {
    const samples = path.join(scratch, "samples.txt");
    await writeSamples(samples);
    // The image's server runs as another user, which has to reach the file.
    chmodSync(scratch, 0o755);
    chmodSync(samples, 0o644);
    const port = startServer(samples);
    console.log(`Prometheus ${SERVER} started on 127.0.0.1:${port}`);
    await checks(port);
    console.log("PASS live Prometheus large-result check");
  } catch (error) {
    console.error("FAIL live Prometheus large-result check");
    console.error(error);
    // exitCode, not process.exit(1): exit would skip the finally below and leave the container running.
    process.exitCode = 1;
  } finally {
    try {
      docker(["rm", "-f", "-v", SERVER]);
    } catch {
      // It may not exist, where the start failed before it.
    }
    rmSync(scratch, { recursive: true, force: true });
  }
}

await main();
