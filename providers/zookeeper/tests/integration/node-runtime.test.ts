/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, signs in with each mechanism in the clear and over TLS, reads and writes, stops a run, and
 * sees a server that goes away or answers what is no answer. The child is bounded in memory and in time.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { scripted } from "../helpers/line";
import { Nodes, Wire } from "../helpers/nodes";
import { SIGN_IN } from "../helpers/served";
import { makeTlsMaterial } from "../helpers/tls-material";
import { reply, type Script, type Sent } from "../helpers/zookeeper-server";

const BOUND_MS = 60_000;
let scratch = "";

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "zookeeper-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
}, BOUND_MS);

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Opens as the host does after admission, with Node's own lookup as the egress service. */
const PROGRAM = `
import { lookup } from "node:dns";
import { pathToFileURL } from "node:url";
const [, , entry, given] = process.argv;
const { connection, tls, statements } = JSON.parse(given);
const { default: { impl } } = await import(pathToFileURL(entry).href);
const context = () => ({
  deadline: Date.now() + 20000, signal: AbortSignal.timeout(20000), env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const ended = (work) => work.catch(({ message }) => message);
const opened = await impl.open({
  ...context(), engine: "zookeeper", connectionId: "node-runtime", connection, tls,
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
}).catch(({ message }) => ({ message }));
if (opened.handle === undefined) console.log(JSON.stringify({ refused: opened.message }));
else {
  const { handle } = opened;
  const run = async (statement, runId) => {
    const { results: [result] } = await impl.console.execute(
      handle, { statement, page: { limit: 500, offset: 0 }, runId }, context());
    const { rows } = await result.next({ maxRows: 1000, maxBytes: 1000000, measure: () => 1 });
    await result.close();
    return rows.map(([first, second]) => [first, second]);
  };
  const answers = [];
  for (const statement of statements) {
    const running = ended(run(statement, "one"));
    if (statement.includes("silent")) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      await impl.console.cancel(handle, { runId: "one" }, context());
    }
    answers.push(await running);
  }
  await impl.close(handle, context());
  console.log(JSON.stringify({ bun: process.versions.bun ?? null, answers }));
}
`;

interface Given {
  readonly connection?: object;
  readonly tls?: object;
  readonly statements?: readonly string[];
}

/** What the program printed. It ends by itself, so no timer and no socket is left after the close. */
async function printed(script: Script, { connection, ...given }: Given = {}): Promise<unknown> {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  const server = await scripted(script);
  const file = path.join(scratch, "program.mjs");
  writeFileSync(file, PROGRAM);
  const entry = path.join(scratch, "out", "dist", "index.mjs");
  const all = { statements: [], ...given, connection: { host: "127.0.0.1", port: server.port, ...connection } };
  const child = Bun.spawn([node, "--max-old-space-size=128", file, entry, JSON.stringify(all)], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
  return JSON.parse(stdout);
}

test(
  "it signs in with each mechanism, in the clear and over TLS",
  async () => {
    const { ca, otherCa, server } = makeTlsMaterial();
    const sasl = { [SIGN_IN.user]: SIGN_IN.password };
    const identity = (scheme: string, id: string) => ({
      bun: null,
      answers: [
        [
          ["ip", "127.0.0.1"],
          [scheme, id],
        ],
      ],
    });
    const asked = { statements: ["whoami"] };
    const verify = { tls: { mode: "verify-full", caCert: ca } };
    for (const [own, more] of [
      [{}, {}],
      [{ tls: server }, verify],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one child after another.
      expect(await printed(own, { ...asked, ...more, connection: SIGN_IN })).toEqual(identity("digest", SIGN_IN.user));
      const connection = { ...SIGN_IN, signIn: "sasl" };
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await printed({ ...own, sasl }, { statements: [], ...more, connection })).toEqual({
        bun: null,
        answers: [],
      });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await printed({ ...own, sasl: {} }, { ...asked, ...more, connection })).toEqual({
        refused: expect.stringContaining("The server refused the sign-in"),
      });
    }
    expect(await printed({ tls: server }, { tls: { mode: "verify-full", caCert: otherCa } })).toEqual({
      refused: expect.stringContaining("could not be verified"),
    });
    expect(await printed({ tls: server }, { tls: { mode: "verify-full", caCert: "no PEM" } })).toEqual({
      refused: expect.stringContaining("The CA certificate under SSL / TLS cannot be used"),
    });
    expect(await printed({ closesUnanswered: true })).toEqual({ refused: expect.stringContaining("maxClientCnxns") });
  },
  BOUND_MS,
);

test(
  "it reads, writes, stops and goes on after a connection that was lost",
  async () => {
    const nodes = new Nodes().plant("/a", { data: "1" }).plant("/a/b");
    const answers = ({ name, path: asked }: Sent) => {
      if (asked.includes("silent")) return "silent";
      return asked.includes("lost") && name !== "close" ? "close" : "usual";
    };
    const statements = [
      "ls /a",
      "get /a",
      "create /a/c x auth::cdrwa",
      "set /a 2",
      "get /a",
      "delete /a/b",
      "get /silent",
      "get /lost",
      "set /lost x",
      "getAllChildrenNumber /a",
    ];
    expect(await printed({ nodes, answers }, { statements, connection: SIGN_IN })).toEqual({
      bun: null,
      answers: [
        [["b", 0]],
        [["/a", "1"]],
        [["/a/c", expect.stringMatching(/^0x/)]],
        [["/a", expect.stringMatching(/^0x/)]],
        [["/a", "2"]],
        [["/a/b", true]],
        "The run was stopped.",
        "The server closed the connection.",
        "The server closed the connection. The write may have been carried out: read the node before you send it again.",
        [["/a", 1]],
      ],
    });
  },
  BOUND_MS,
);

describe("an answer that is none", () => {
  const NOT_ONE = "The answer is not one of ZooKeeper. Check Host and Port.";
  // Its first four bytes are read as a length.
  const TOO_LARGE = "The answer is larger than 32 MiB, the most one request may take.";
  const broken: readonly (readonly [string, (xid: number) => Buffer, string?])[] = [
    ["another number", (xid) => reply(xid + 7, 0, Buffer.alloc(68))],
    ["a record that ends early", (xid) => reply(xid, 0, Buffer.alloc(9))],
    ["a list of a negative length", (xid) => reply(xid, 0, new Wire().int(-2).raw(Buffer.alloc(68)).done())],
    ["a text of a negative length", (xid) => reply(xid, 0, new Wire().int(1).int(-5).raw(Buffer.alloc(68)).done())],
    ["a text longer than the record", (xid) => reply(xid, 0, new Wire().int(1).int(900).raw(Buffer.alloc(68)).done())],
    ["a negative length", () => new Wire().int(-9).done()],
    ["text", () => Buffer.from("HTTP/1.1 400 Bad Request\r\n\r\n"), TOO_LARGE],
  ];
  /** As one part, with a whole answer behind it, and in two parts. */
  const ways: Readonly<Record<string, (bytes: Buffer, sent: Sent) => Promise<Buffer>>> = {
    alone: async (bytes) => bytes,
    "with another behind it": async (bytes, { xid }) => Buffer.concat([bytes, reply(xid + 1, -101)]),
    "in two parts": async (bytes, { socket }) => {
      const half = Math.min(18, bytes.length - 1);
      socket.write(bytes.subarray(0, half));
      await Bun.sleep(15);
      return bytes.subarray(half);
    },
  };

  test.each(Object.keys(ways))(
    "%s ends its run in words, and the next one is answered",
    async (way) => {
      for (const [, bytes, message = NOT_ONE] of broken) {
        let done = false;
        const answers = async (sent: Sent) => {
          if (sent.name !== "getChildren" || done) return "usual" as const;
          done = true;
          return (ways[way] as (typeof ways)[string])(bytes(sent.xid), sent);
        };
        // oxlint-disable-next-line no-await-in-loop -- one child after another.
        expect(await printed({ answers }, { statements: ["ls /", "ls /"] })).toEqual({
          bun: null,
          answers: [message, [["zookeeper", 0]]],
        });
      }
    },
    BOUND_MS,
  );
});
