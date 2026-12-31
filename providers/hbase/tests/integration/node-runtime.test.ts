/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under: a
 * child loads the bundle, opens it in the clear and over TLS, reads, writes and stops a run, and meets answers that
 * would cost it its memory. Each child is bounded in memory and in time, and ends by itself, so nothing is left after
 * the close.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { type HBaseServer, hbaseServer, type TakeOver } from "../helpers/hbase-server";
import { SIGN_IN } from "../helpers/credentials";
import { makeTlsMaterial } from "../helpers/tls-material";

const BOUND_MS = 90_000;
const MIB = 1_048_576;
let scratch = "";
const servers: HBaseServer[] = [];

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "hbase-node-runtime-"));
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
// The bound of the heap holds no buffer, so the process ends itself where it takes far more than any case may.
setInterval(() => {
  if (process.memoryUsage.rss() > 1500 * 1048576) throw new Error("This process holds more than 1,500 MiB.");
}, 50).unref();
const opened = await impl.open({
  ...context(), engine: "hbase", connectionId: "node-runtime", connection, ...(tls === undefined ? {} : { tls }),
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
    let first;
    for (let done = false; !done;) {
      const batch = await result.next({ maxRows: 5000, maxBytes: 16000000, measure: () => 1 });
      first ??= batch.rows[0];
      count += batch.rows.length;
      done = batch.done;
    }
    await result.close();
    return count > 1 ? count : (first ?? []).slice(0, 4).filter((cell) => typeof cell !== "number");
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
  readonly served?: Parameters<typeof hbaseServer>[0];
  readonly heapMiB?: number;
}

interface Printed {
  readonly refused?: string;
  readonly bun?: null;
  readonly answers?: readonly unknown[];
  readonly grew?: number;
}

async function printed({ connection, take, served, heapMiB = 256, ...given }: Given = {}): Promise<Printed> {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  const server = await hbaseServer(served);
  servers.push(server);
  server.take = take;
  const file = path.join(scratch, "program.mjs");
  writeFileSync(file, PROGRAM);
  const entry = path.join(scratch, "out", "dist", "index.mjs");
  const all = {
    statements: [],
    ...given,
    connection: { host: "127.0.0.1", port: server.port, ...SIGN_IN, ...connection },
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
  "it opens, reads and writes, in the clear and over TLS",
  async () => {
    const { ca, otherCa, server, client } = makeTlsMaterial();
    const statements = [
      "put 'orders', \"\\x00/*\", 'd:q', 'one two'",
      "get 'orders', \"\\x00/*\"",
      "deleteall 'orders', \"\\x00/*\"",
      "list",
    ];
    const answers = [
      ['"\\x00/*"', "d:q", "written"],
      ['"\\x00/*"', "d:q", "one two"],
      ['"\\x00/*"', null, "deleted"],
      3,
    ];
    expect(await printed({ statements })).toMatchObject({ bun: null, answers });
    const verify = { mode: "verify-full", caCert: ca };
    expect(await printed({ statements, served: server, tls: verify })).toMatchObject({ bun: null, answers });

    const unknown = await printed({ served: server, tls: { ...verify, caCert: otherCa } });
    expect(unknown.refused).toContain("could not be verified");
    const asking = { ...server, ca, requestCert: true, rejectUnauthorized: true };
    expect(await printed({ served: asking, tls: verify })).toEqual({
      refused: "The server asks for a client certificate. Give one under SSL / TLS.",
    });
    const given = { ...verify, clientCert: client.cert, clientKey: client.key };
    expect(await printed({ statements, served: asking, tls: given })).toMatchObject({ answers });
    expect((await printed({ tls: verify })).refused).toStartWith("The server does not speak TLS on this port.");
  },
  BOUND_MS,
);

test(
  "a run that is stopped ends, and a write says what is known of it",
  async () => {
    const take: TakeOver = ({ method, query }) => {
      if (method === "DELETE") return Bun.sleep(300).then(() => ({ body: "" }));
      return query.get("limit") === "500" ? null : undefined;
    };
    const statements = ["scan 'orders'", "deleteall 'orders', 'a'"];
    const { answers } = await printed({ statements, stops: true, take });
    expect(answers).toEqual(["The request was cancelled.", "The run was stopped, and the write was carried out."]);
  },
  BOUND_MS,
);

const cell = (row: string, value: string, timestamp = 1): string =>
  `{"key":"${Buffer.from(row).toString("base64")}","Cell":[{"column":"ZDpx","timestamp":${timestamp},"$":"${value}"}]}`;
const scanned =
  (
    answer: Parameters<TakeOver> extends [infer Request, infer Response]
      ? (request: Request, response: Response) => ReturnType<TakeOver>
      : never,
  ): TakeOver =>
  (request, response) =>
    request.path.endsWith("/*") ? answer(request, response) : undefined;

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

const LARGE =
  "The cells asked for are larger than 32 MiB together, the most one request may take. Name fewer columns or fewer VERSIONS.";
const DEEP = "The answer nests deeper than 16 levels, the most one request may take.";
const digits = (at: number): string => String(at).padStart(7, "0");

/** Rows of one cell of `bytes`, `count` in all, as many at once as are asked for. */
function valued(count: number, bytes: number, byte: number): TakeOver {
  const value = Buffer.alloc(bytes, byte).toString("base64");
  let next = 0;
  return scanned(({ query }) => {
    const last = Math.min(count, next + Number(query.get("limit")));
    if ((last - next) * value.length > 34 * MIB) return { body: "x".repeat(33 * MIB) };
    const rows = Array.from({ length: last - next }, (_, at) => cell(digits(next + at), value));
    next = last;
    return { body: `{"Row":[${rows.join(",")}]}` };
  });
}

describe("under a bound on its memory", () => {
  const cases: readonly (readonly [string, string, () => TakeOver, unknown, number])[] = [
    [
      "an answer without an end is left",
      "scan 'orders'",
      () => scanned((_, response) => endless(response)),
      LARGE,
      260,
    ],
    [
      "an answer of 100,000 levels is refused",
      "scan 'orders'",
      () => scanned(() => ({ body: "[".repeat(100_000) })),
      DEEP,
      60,
    ],
    [
      "8,000,000 empty rows are refused",
      "scan 'orders'",
      () => scanned(() => ({ body: `{"Row":[${"{},".repeat(8_000_000)}{}]}` })),
      LARGE,
      260,
    ],
    ["300 values of 500,000 bytes that are text", "scan 'orders'", () => valued(300, 500_000, 0x76), 300, 420],
    ["1,000 values of 60,000 bytes that are none", "scan 'orders'", () => valued(1_000, 60_000, 0xff), 1_000, 420],
    ["8 values of 10 MiB", "scan 'orders'", () => valued(8, 10 * MIB, 0xff), 8, 420],
  ];
  test.each(cases)(
    "%s",
    async (_, statement, take, outcome, most) => {
      const { answers = [], grew = 0 } = await printed({ statements: [statement], take: take() });
      expect(answers).toEqual([outcome]);
      expect(grew).toBeLessThan(most);
    },
    BOUND_MS,
  );
});
