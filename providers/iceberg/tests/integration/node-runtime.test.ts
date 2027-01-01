/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under: a
 * child loads the bundle, opens it in the clear and over TLS, reads and stops a run, and meets answers that would cost
 * it its memory. Each child is bounded in memory and in time, and ends by itself, so nothing is left after the close.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { type Catalog, catalogServer, type TakeOver } from "../helpers/catalog-server";
import { WITH_OAUTH, WITH_TOKEN } from "../helpers/credentials";
import { SHOP, table } from "../helpers/metadata";
import { makeTlsMaterial } from "../helpers/tls-material";

const BOUND_MS = 90_000;
const MIB = 1_048_576;
let scratch = "";
const servers: Catalog[] = [];

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "iceberg-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
}, BOUND_MS);
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Opens as the host does after admission, with Node's own lookup as the egress service. */
const PROGRAM = `
import { lookup } from "node:dns";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [, , entry, given] = process.argv;
const { connection, tls, statements, stops } = JSON.parse(given);
const { default: { impl } } = await import(pathToFileURL(entry).href);
const context = () => ({
  deadline: Date.now() + 60000, signal: AbortSignal.timeout(60000), env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
/** The most this process held, in MiB. Only Linux tells it of this process alone. */
const most = () => process.platform === "linux"
  ? Number(/^VmHWM:\\s+(\\d+) kB$/m.exec(readFileSync("/proc/self/status", "utf8"))[1]) / 1024 : 0;
const opened = await impl.open({
  ...context(), engine: "iceberg", connectionId: "node-runtime", connection, ...(tls === undefined ? {} : { tls }),
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
}).catch(({ message }) => ({ message }));
if (opened.handle === undefined) console.log(JSON.stringify({ refused: opened.message }));
else {
  const { handle } = opened;
  const before = most();
  const run = async (statement) => {
    const { results: [result] } = await impl.console.execute(
      handle, { statement, page: { unlimited: true }, runId: "one" }, context());
    let count = 0;
    for (let done = false; !done;) {
      const batch = await result.next({ maxRows: 5000, maxBytes: 16000000, measure: () => 1 });
      count += batch.rows.length;
      done = batch.done;
    }
    await result.close();
    return count;
  };
  const answers = [];
  for (const statement of statements) {
    const running = run(statement).catch(({ message }) => message);
    if (stops) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      await impl.console.cancel(handle, { runId: "one" }, context());
    }
    answers.push(await running);
  }
  await impl.close(handle, context());
  console.log(JSON.stringify({ bun: process.versions.bun ?? null, answers, grew: Math.round(most() - before) }));
}
`;

interface Given {
  readonly connection?: object;
  readonly tls?: object;
  readonly statements?: readonly string[];
  readonly stops?: boolean;
  readonly take?: TakeOver;
  readonly served?: Parameters<typeof catalogServer>[0];
  readonly heapMiB?: number;
}

interface Printed {
  readonly refused?: string;
  readonly bun?: null;
  readonly answers?: readonly unknown[];
  readonly grew?: number;
}

async function printed({ connection, take, served, heapMiB = 512, ...given }: Given = {}): Promise<Printed> {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  const server = Object.assign(await catalogServer(served), { world: SHOP, take });
  servers.push(server);
  const file = path.join(scratch, "program.mjs");
  writeFileSync(file, PROGRAM);
  const entry = path.join(scratch, "out", "dist", "index.mjs");
  const all = {
    statements: [],
    ...given,
    connection: { host: "127.0.0.1", port: server.port, ...WITH_TOKEN, ...connection },
  };
  const child = Bun.spawn([node, `--max-old-space-size=${heapMiB}`, file, entry, JSON.stringify(all)], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
  return JSON.parse(stdout) as Printed;
}

test(
  "it opens and reads, in the clear and over TLS",
  async () => {
    const { ca, otherCa, server, client } = makeTlsMaterial();
    const statements = ["list shop", "describe shop.orders", "snapshots shop.orders"];
    const answers = [4, 19, 3];
    expect(await printed({ statements })).toMatchObject({ bun: null, answers });
    const verify = { mode: "verify-full", caCert: ca };
    expect(await printed({ statements, served: server, tls: verify, connection: WITH_OAUTH })).toMatchObject({
      bun: null,
      answers,
    });

    const unknown = await printed({ served: server, tls: { ...verify, caCert: otherCa } });
    expect(unknown.refused).toContain("could not be verified");
    const asking = { ...server, ca, requestCert: true };
    expect((await printed({ served: asking, tls: verify })).refused).toStartWith(
      "The server asks for a client certificate.",
    );
    const given = { ...verify, clientCert: client.cert, clientKey: client.key };
    expect(await printed({ statements, served: asking, tls: given })).toMatchObject({ answers });
    expect((await printed({ tls: verify })).refused).toStartWith("The server does not speak TLS on this port.");
  },
  BOUND_MS,
);

test(
  "a run that is stopped ends",
  async () => {
    const take: TakeOver = ({ path: asked }) => (asked.endsWith("/orders") ? null : undefined);
    const { answers } = await printed({ statements: ["snapshots shop.orders"], stops: true, take });
    expect(answers).toEqual(["The request was cancelled."]);
  },
  BOUND_MS,
);

/** Answers the one table with `body`. */
const ofTable =
  (body: () => unknown): TakeOver =>
  ({ path: asked }) =>
    asked.endsWith("/orders") ? { body: body() } : undefined;

/** An answer that goes on until its reader leaves, or until it is clear that it does not. */
function endless(response: ServerResponse): null {
  const piece = "x".repeat(MIB);
  let sent = 0;
  const more = (): void => {
    while (sent < 256 && !response.destroyed) {
      sent += 1;
      if (!response.write(piece)) return void response.once("drain", more);
    }
    response.end();
  };
  more();
  return null;
}

const schema = (fields: string): string => `{"metadata":{"schemas":[{"fields":${fields}}]}}`;
const column = (id: number, type: string, name = `c${id}`): string =>
  `{"id":${id},"name":"${name}","type":${type},"required":false}`;
const many = (count: number, of: (at: number) => string): string =>
  Array.from({ length: count }, (_, at) => of(at)).join(",");
const nested = (depth: number): string => {
  const around = '{"type":"struct","fields":[{"name":"a","type":';
  return `${around.repeat(depth)}"int"${"}]}".repeat(depth)}`;
};
const ring = (count: number) => {
  const all = table(count);
  const first = all.metadata.snapshots[0] as Record<string, unknown>;
  first["parent-snapshot-id"] = 999 + count;
  return all;
};
const SNAPSHOTS = "snapshots shop.orders";
const LARGE =
  "The metadata of this table is larger than 24 MiB or 750,000 values, which is about 30,000 snapshots. describe and list-refs read less of it. Expiring old snapshots makes it small again.";
const LARGE_ANSWER = "The answer is larger than 24 MiB, the most one request may take.";
const DEEP = "The answer nests deeper than 128 levels, the most one request may take.";
const NO_CATALOG = "The answer is not one of an Iceberg REST catalog. Check Host, Port and Path prefix.";

describe("under a bound on its memory", () => {
  const cases: readonly (readonly [string, string, () => TakeOver, unknown])[] = [
    ["35,000 snapshots are read", SNAPSHOTS, () => ofTable(() => table(35_000)), 35_000],
    ["100,000 snapshots are refused", SNAPSHOTS, () => ofTable(() => table(100_000)), LARGE],
    [
      "an answer without an end is left",
      SNAPSHOTS,
      () =>
        ({ path: asked }, response) =>
          asked.endsWith("/orders") ? endless(response) : undefined,
      LARGE,
    ],
    [
      "and by a smaller request as well",
      "describe shop.orders",
      () =>
        ({ path: asked }, response) =>
          asked.endsWith("/orders") ? endless(response) : undefined,
      LARGE_ANSWER,
    ],
    [
      "a type of 5,000 levels is refused",
      "schema shop.orders",
      () => ofTable(() => schema(`[${column(1, nested(5_000))}]`)),
      DEEP,
    ],
    [
      "100,000 columns are read",
      "schema shop.orders",
      () => ofTable(() => schema(`[${many(100_000, (at) => column(at, '"int"'))}]`)),
      100_000,
    ],
    [
      "a name of 20 MB is cut",
      "schema shop.orders",
      () => ofTable(() => schema(`[${column(1, nested(30), "x".repeat(20_000_000))}]`)),
      31,
    ],
    [
      "a million empty lists are refused",
      SNAPSHOTS,
      () => ofTable(() => `{"metadata":{"snapshots":[${many(1_000_000, () => "[]")}]}}`),
      LARGE,
    ],
    [
      "300,000 empty lists are no snapshots",
      SNAPSHOTS,
      () => ofTable(() => `{"metadata":{"snapshots":[${many(300_000, () => "[]")}]}}`),
      NO_CATALOG,
    ],
    [
      "700,000 properties are refused",
      "properties get table shop.orders",
      () => ofTable(() => `{"metadata":{"properties":{${many(700_000, (at) => `"p${at}":"a"`)}}}}`),
      "The answer has more than 50,000 properties, branches or partition fields in one place, the most this package reads.",
    ],
    ["a ring of snapshots ends", "history shop.orders", () => ofTable(() => ring(10_000)), 10_000],
    [
      "half an answer is none",
      SNAPSHOTS,
      () => ofTable(() => JSON.stringify(table(1_000)).slice(0, 100_000)),
      NO_CATALOG,
    ],
  ];
  test.each(cases)(
    "%s",
    async (_, statement, take, outcome) => {
      const { answers = [], grew = 0 } = await printed({ statements: [statement], take: take() });
      expect(answers).toEqual([outcome]);
      // Measured at 200 MiB at most, and what another release of Node takes differs.
      expect(grew).toBeLessThan(400);
    },
    BOUND_MS,
  );
});
