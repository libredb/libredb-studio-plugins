/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, opens its record on what both servers answered, reads rows and a source, ends a statement,
 * and is sent messages that are broken or would cost it its memory. The child is bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { blockAnswer, encodeBlock, serverFrame } from "../helpers/blocks";
import { replayed, VERSIONS } from "../helpers/captures";
import { PASSWORD, USER } from "../helpers/credentials";
import { type FakeAnswer, type FakeSession, type FakeTdengine, fakeTdengine } from "../helpers/fake-tdengine";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
const COLUMN = { name: "n", type: 4 };
const BLOCK = encodeBlock([COLUMN], [[7]]);

/** A block answer that is broken by its length, sent as a whole, in two parts, or with another behind it. */
function brokenBlock(how: string, { socket }: FakeSession): FakeAnswer {
  return {
    columns: [COLUMN],
    blocks: (function* () {
      const bytes = blockAnswer(BigInt(3), BigInt(1), { block: BLOCK });
      bytes.writeUInt32LE(0x7fffffff, 51);
      const frame = serverFrame(0x82, bytes);
      if (how === "parts") {
        socket.write(frame.subarray(0, 60));
        setTimeout(() => socket.write(frame.subarray(60)), 20);
      } else socket.write(how === "followed" ? Buffer.concat([frame, serverFrame(0x81, "{}")]) : frame);
      yield "silent" as const;
    })(),
  };
}

/** Messages that state or send far more than the package takes. */
function hostile(sql: string, session: FakeSession): FakeAnswer | undefined {
  const [, name = ""] = /^select '(\w+)'$/.exec(sql) ?? [];
  const { socket } = session;
  switch (name) {
    case "alone":
    case "parts":
    case "followed":
      return brokenBlock(name, session);
    case "stated": {
      const head = Buffer.alloc(10);
      head.writeUInt16BE(0x827f, 0);
      head.writeBigUInt64BE(BigInt(2) ** BigInt(62), 2);
      socket.write(head);
      return "silent";
    }
    case "endless": {
      // A text in frames without an end, which stops at 64 MiB so that a package that read on would fail here.
      let sent = 0;
      const more = (): void => {
        for (; sent < 64 && !socket.destroyed;) {
          sent += 1;
          if (!socket.write(serverFrame(sent === 1 ? 0x01 : 0x00, Buffer.alloc(MIB, "x"))))
            return void socket.once("drain", more);
        }
      };
      more();
      return "silent";
    }
    case "words":
      return { code: 1, message: "\\".repeat(MIB) };
    default:
      return undefined;
  }
}

let scratch = "";
const servers: FakeTdengine[] = [];

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "tdengine-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
}, BOUND_MS);

afterAll(async () => {
  await Promise.all(servers.map((server) => server.close()));
  rmSync(scratch, { recursive: true, force: true });
});

/** Opens the record as the host does after admission, with Node's own lookup as the egress service. */
const PROGRAM = `
import { lookup } from "node:dns";
import { pathToFileURL } from "node:url";
const [, , entry, port, user, password] = process.argv;
const { default: { impl } } = await import(pathToFileURL(entry).href);
const context = () => ({
  deadline: Date.now() + 30000, signal: AbortSignal.timeout(30000), env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const { handle } = await impl.open({
  ...context(), engine: "tdengine", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port), user, password },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
const read = async (statement, runId) => {
  const { results: [result] } = await impl.console.execute(handle, { statement, page: { limit: 501, offset: 0 }, runId }, context());
  const { rows } = await result.next({ maxRows: 1000, maxBytes: 1000000, measure: () => 1 });
  await result.close();
  return rows;
};
const ended = (work) => work.then(() => "answered", ({ message }) => message);
const [first] = await read("select * from nano.types order by ts");
const source = await impl.objects.source(handle, { path: ["power", "meters"], kind: "supertable" }, context());
const broken = {};
for (const name of ["alone", "parts", "followed", "stated", "endless", "words"]) broken[name] = await ended(read("select '" + name + "'"));
const slow = ended(read("select sleep(9)", "run"));
await new Promise((resolve) => setTimeout(resolve, 100));
const cancelled = await impl.console.cancel(handle, { runId: "run" }, context());
const slowEnded = await slow;
await impl.close(handle, context());
console.log(JSON.stringify({
  bun: process.versions.bun ?? null, time: first[0], decimal: first[16], parts: source.parts.map(({ id }) => id),
  broken, cancelled, slow: slowEnded, mib: Math.round(process.resourceUsage().maxRSS / 1024),
}));
`;

const TOO_LARGE =
  "One part of this answer is larger than this package reads, which is 64 MiB of rows or 4 MiB of anything else. Name fewer columns. The statement may have been carried out. Look at the data before you run it again.";
const UNREADABLE = "TDengine sent a message this package cannot read.";

test.each(VERSIONS)(
  "the built bundle under Node.js on what TDengine %s answers",
  async (version) => {
    const server = await fakeTdengine({
      version,
      answer: (sql, session) =>
        sql === "select sleep(9)" ? "running" : (hostile(sql, session) ?? replayed(version, sql)),
    });
    servers.push(server);
    const node = Bun.which("node");
    if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
    const file = path.join(scratch, "program.mjs");
    writeFileSync(file, PROGRAM);
    const entry = path.join(scratch, "out", "dist", "index.mjs");
    const child = Bun.spawn([node, "--max-old-space-size=256", file, entry, String(server.port), USER, PASSWORD], {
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
    const found = JSON.parse(stdout) as { readonly mib: number };
    expect(found).toMatchObject({
      bun: null,
      time: "2024-01-01T00:00:00.123456789Z",
      decimal: "1234567890123456789012345678.0123456789",
      parts: ["definition", "state", "subtables"],
      broken: {
        alone: UNREADABLE,
        parts: UNREADABLE,
        followed: UNREADABLE,
        stated: TOO_LARGE,
        endless: TOO_LARGE,
        words: "(the server's text is longer than 64 KiB and is not shown) (code 1)",
      },
      cancelled: { cancelled: true },
      slow: "The server ended the statement. Rows an INSERT had stored by then stay.",
    });
    expect(found.mib).toBeLessThan(300);
  },
  BOUND_MS,
);
