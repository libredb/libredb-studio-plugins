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
import { replayed, SERVERS } from "../helpers/captures";
import { PASSWORD, USER } from "../helpers/credentials";
import { type FakeAnswer, type FakeIgnite, fakeIgnite, framed, i32, i64, NODE } from "../helpers/fake-ignite";

/** Messages that are broken by their length, by what they are, or by how much they say. */
const HOSTILE: Readonly<Record<string, FakeAnswer>> = {
  short: { raw: i32(3) },
  negative: { raw: i32(-1) },
  unasked: { raw: framed(Buffer.concat([i64(99), Buffer.alloc(2)])) },
  followed: { raw: Buffer.concat([framed(Buffer.concat([i64(99), Buffer.alloc(2)])), framed(Buffer.alloc(20))]) },
  stated: { raw: i32(0x7fffffff) },
  rows: { body: Buffer.concat([i64(1), i32(1), Buffer.from([9]), i32(1), Buffer.from("N"), i32(0x7fffffff)]) },
  words: { status: 1, message: "\\".repeat(1_048_576) },
};

let scratch = "";
const servers: FakeIgnite[] = [];

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "ignite-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
});

afterAll(async () => {
  await Promise.all(servers.map((server) => server.close()));
  rmSync(scratch, { recursive: true, force: true });
});

/** Opens the record as the host does after admission, with Node's own lookup as the egress service. */
const PROGRAM = `
import { lookup } from "node:dns";
import { pathToFileURL } from "node:url";
const [, , entry, port, user, password, names] = process.argv;
const { default: { impl } } = await import(pathToFileURL(entry).href);
const context = () => ({
  deadline: Date.now() + 30000, signal: AbortSignal.timeout(30000), env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const { handle } = await impl.open({
  ...context(), engine: "ignite", connectionId: "node-runtime",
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
const [first] = await read("SELECT * FROM T_ALL ORDER BY ID");
const source = await impl.objects.source(handle, { path: ["PUBLIC", "CITY"], kind: "table" }, context());
const broken = {};
for (const name of names.split(",")) broken[name] = await ended(read("SELECT '" + name + "'"));
const slow = ended(read("SELECT 9", "run"));
await new Promise((resolve) => setTimeout(resolve, 50));
const cancelled = await impl.console.cancel(handle, { runId: "run" }, context());
const slowEnded = await slow;
await impl.close(handle, context());
console.log(JSON.stringify({
  bun: process.versions.bun ?? null, first: [first[4], first[5], first[14], first[15]], parts: source.parts.map(({ id }) => id),
  broken, cancelled, slow: slowEnded, mib: Math.round(process.resourceUsage().maxRSS / 1024),
}));
`;

const UNREADABLE = "Ignite sent a message this package cannot read.";

test.each(SERVERS)("the built bundle under Node.js on what %s answers", async (captured) => {
  const { promise: slow, resolve: finish } = Promise.withResolvers<FakeAnswer>();
  const server = await fakeIgnite({
    version: null,
    answer({ sql }) {
      if (sql === "SELECT 9") return slow;
      if (sql.startsWith("SELECT QUERY_ID FROM")) {
        return { columns: ["QUERY_ID"], rows: [[`${NODE}_1`]] };
      }
      if (sql.startsWith("KILL")) {
        finish({ status: 1, message: "57014: The query was cancelled while executing." });
        return { changed: 0 };
      }
      return HOSTILE[/^SELECT '(\w+)'$/.exec(sql)?.[1] ?? ""] ?? replayed(captured, sql);
    },
  });
  servers.push(server);
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  const file = path.join(scratch, "program.mjs");
  writeFileSync(file, PROGRAM);
  const entry = path.join(scratch, "out", "dist", "index.mjs");
  const args = [file, entry, String(server.port), USER, PASSWORD, Object.keys(HOSTILE).join()];
  const child = Bun.spawn([node, "--max-old-space-size=256", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 4_000,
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
    first: [
      "9223372036854775807",
      "12345678901234567890.0123456789",
      expect.stringMatching(/^2026-02-28 23:59:59/),
      "550e8400-e29b-41d4-a716-446655440000",
    ],
    parts: ["state", "structure"],
    broken: {
      short: UNREADABLE,
      negative: UNREADABLE,
      unasked: UNREADABLE,
      followed: UNREADABLE,
      stated: expect.stringContaining("more than the 64 MB"),
      rows: UNREADABLE,
      words: "The server refused it.",
    },
    cancelled: { cancelled: true },
    slow: "The statement was cancelled.",
  });
  expect(found.mib).toBeLessThan(200);
});
