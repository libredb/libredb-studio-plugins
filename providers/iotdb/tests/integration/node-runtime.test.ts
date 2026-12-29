/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, opens its record on what each server answered, reads rows and a source, ends a statement,
 * and is sent messages that are broken or would cost it its memory. The child is bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { replayed, VERSIONS } from "../helpers/captures";
import { PASSWORD, USER } from "../helpers/credentials";
import { type FakeAnswer, type FakeIotdb, fakeIotdb, type FakeSession } from "../helpers/fake-iotdb";
import { encodeBlock, framed, reply } from "../helpers/wire";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
const COLUMN = { name: "n", type: "TEXT" };
/** The number of the call that runs the statement, on a session of its own. */
const EXECUTE = 3;

/** An answer whose one text states far more bytes than there are, sent whole, in two parts, or with one behind it. */
function brokenBlock(how: string, { socket }: FakeSession): FakeAnswer {
  const block = encodeBlock([COLUMN], [["x"]]);
  block.writeInt32BE(0x7fffffff, block.length - 5);
  const answer = framed(
    reply("executeStatementV2", EXECUTE, {
      0: {
        struct: {
          1: { struct: { 1: { i32: 200 } } },
          2: { i64: BigInt(1) },
          3: { strings: ["n"] },
          6: { strings: ["TEXT"] },
          13: { strings: [block] },
          14: { bool: false },
        },
      },
    }),
  );
  if (how === "parts") {
    socket.write(answer.subarray(0, 60));
    setTimeout(() => socket.write(answer.subarray(60)), 20);
  } else socket.write(how === "followed" ? Buffer.concat([answer, answer]) : answer);
  return "silent";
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
    case "stated":
      socket.write(Buffer.from("7fffffff80010002", "hex"));
      return "silent";
    case "endless": {
      // The most one answer may state, and then more of it than that.
      let sent = 0;
      socket.write(Buffer.from([0x04, 0, 0, 0]));
      const more = (): void => {
        for (; sent < 80 && !socket.destroyed;) {
          sent += 1;
          if (!socket.write(Buffer.alloc(MIB, "x"))) return void socket.once("drain", more);
        }
      };
      more();
      return "silent";
    }
    case "words":
      return { code: 701, message: "\\".repeat(MIB) };
    default:
      return undefined;
  }
}

let scratch = "";
const servers: FakeIotdb[] = [];

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "iotdb-node-runtime-"));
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
  ...context(), engine: "iotdb", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port), user, password },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
const read = async (statement, runId) => {
  const { results: [result] } = await impl.console.execute(handle, { statement, page: { limit: 501, offset: 0 }, runId }, context());
  const { rows } = await result.next({ maxRows: 1000, maxBytes: 1000000, measure: () => 1 });
  await result.close();
  return { rows, names: result.columns.map(({ name }) => name) };
};
const ended = (work) => work.then(() => "answered", ({ message }) => message);
const { rows: [first], names } = await read("select * from root.plant.types");
const source = await impl.objects.source(handle, { path: ["root.plant.line1", "pump1"], kind: "device" }, context());
const broken = {};
for (const name of ["alone", "parts", "followed", "stated", "endless", "words"]) broken[name] = await ended(read("select '" + name + "'"));
const slow = ended(read("select sum(s) from root.x", "run"));
await new Promise((resolve) => setTimeout(resolve, 100));
const cancelled = await impl.console.cancel(handle, { runId: "run" }, context());
const slowEnded = await slow;
await impl.close(handle, context());
console.log(JSON.stringify({
  bun: process.versions.bun ?? null, time: first[0], whole: first[names.indexOf("root.plant.types.s_int64")],
  parts: source.parts.map(({ id }) => id), broken, cancelled, slow: slowEnded,
  mib: Math.round(process.resourceUsage().maxRSS / 1024),
}));
`;

const UNREADABLE = "The server sent a message this package cannot read.";

test.each(VERSIONS.tree)(
  "the built bundle under Node.js on what IoTDB %s answers",
  async (version) => {
    const server = await fakeIotdb({
      version,
      answer: (sql, session) => {
        if (sql.startsWith("select sum")) return "running";
        // What runs is the stand-in's own to say.
        return sql === "SHOW QUERIES" ? undefined : (hostile(sql, session) ?? replayed(version, "tree", sql));
      },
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
      time: "1970-01-01T00:00:00.001Z",
      whole: "9223372036854775807",
      parts: ["series", "device"],
      broken: {
        alone: UNREADABLE,
        parts: UNREADABLE,
        followed: UNREADABLE,
        stated: expect.stringContaining("larger than 64 MiB"),
        endless: UNREADABLE,
        words: "(the server's text is longer than 64 KiB and is not shown) (code 701)",
      },
      cancelled: { cancelled: true },
      slow: "The server ended the statement.",
    });
    expect(found.mib).toBeLessThan(400);
  },
  BOUND_MS,
);
