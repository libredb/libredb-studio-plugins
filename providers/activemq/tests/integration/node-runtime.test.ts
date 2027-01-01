/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, opens its record on the captured answers, looks at a queue, and is refused answers that
 * would cost it its memory. The child is bounded in memory and in time, so one that read on would end.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { PASSWORD, USER } from "../helpers/credentials";
import { type FakeBridge, fakeBridge, type Handler, type Page } from "../helpers/fake-bridge";
import { capturedReplies } from "../helpers/fixtures";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
/** What an answer without an end stops at, so a package that read on would fail here and not fill the machine. */
const ENDLESS_MIB = 128;
const message = (rest: string): Page => ({ body: `[{"status":200,"value":{}},{"status":200,"value":[${rest}]}]` });
const text = (data: string): Page => ({ body: JSON.stringify({ status: 200, value: data }) });

/** An answer that goes on for as long as it is read. */
const endless: Handler = (_recorded, response) => {
  response.writeHead(200, { "content-type": "application/json" });
  const piece = "x".repeat(MIB);
  let sent = 0;
  const more = (): void => {
    for (; sent < ENDLESS_MIB && !response.destroyed;) {
      sent += 1;
      if (!response.write(piece)) return void response.once("drain", more);
    }
    response.end();
  };
  more();
  return undefined;
};

/** What is answered to a command, by the queue it names or the list it asks for. */
const HOSTILE: Readonly<Record<string, Page | Handler>> = {
  "browse parts": message(`${"{},".repeat(1_000_000)}{}`),
  "browse deep": message("[".repeat(7 * MIB)),
  "browse wordy": message(`{"messageID":1,"StringProperties":{"${"n".repeat(30 * MIB)}":1}}`),
  "browse slashes": { status: 500, body: "\\".repeat(30 * MIB) },
  "browse endless": endless,
  // A list is a text of JSON in the text of the answer.
  queues: text(`{"data":[${"[".repeat(100_000)}`),
  addresses: text(`{"data":[${"{},".repeat(1_000_000)}{}]}`),
};

let scratch = "";
let server: FakeBridge;
let asked = "";

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "activemq-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  const captured = capturedReplies({ engine: "artemis", version: "2.58.0" });
  server = await fakeBridge({
    page: (recorded, response) => {
      const [first] = recorded.reads;
      const value = String((first?.body.arguments as readonly unknown[] | undefined)?.[0] ?? "");
      if (first?.id === "queueNamed") asked = `browse ${(JSON.parse(value) as { value: string }).value}`;
      const given = HOSTILE[first?.id === "figures" ? asked : (first?.id ?? "")];
      if (given !== undefined) return typeof given === "function" ? given(recorded, response) : given;
      const replies = recorded.reads.map((read) => {
        const reply = captured.get(JSON.stringify(read.body));
        if (reply !== undefined || read.id !== "queueNamed") return reply;
        const { value: name } = JSON.parse(value) as { value: string };
        return { status: 200, value: JSON.stringify({ data: [{ name, address: name, routingType: "ANYCAST" }] }) };
      });
      return { body: JSON.stringify(recorded.text.startsWith("[") ? replies : replies[0]) };
    },
  });
}, BOUND_MS);

afterAll(async () => {
  await server.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** Opens the record as the host does after admission, with Node's own lookup as the egress service, and runs commands. */
const PROGRAM = `
import { lookup } from "node:dns";
import { pathToFileURL } from "node:url";
const [, , entry, port, user, password] = process.argv;
const { default: { impl } } = await import(pathToFileURL(entry).href);
const context = () => ({
  deadline: Date.now() + 30000, signal: AbortSignal.timeout(30000), env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const { handle, serverVersion } = await impl.open({
  ...context(), engine: "artemis", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port), user, password },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
const run = async (statement) => {
  const { results: [result] } = await impl.console.execute(handle, { statement, page: { limit: 501, offset: 0 } }, context());
  const { rows } = await result.next({ maxRows: 1000, maxBytes: 1000000, measure: () => 1 });
  await result.close();
  return rows;
};
const kinds = (await run("browse kinds")).map((row) => row[5] ?? null);
const refused = [];
let most = 0;
const before = process.memoryUsage().rss;
for (const statement of ${JSON.stringify(Object.keys(HOSTILE))}) {
  refused.push(await run(statement).then(() => "answered", ({ message }) => message));
  most = Math.max(most, process.memoryUsage().rss);
}
await impl.close(handle, context());
console.log(JSON.stringify({ bun: process.versions.bun ?? null, serverVersion, kinds, refused, mib: Math.round((most - before) / 1048576) }));
`;

test(
  "the built bundle under Node.js opens a connection, looks at a queue, and refuses hostile answers",
  async () => {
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
    const { mib, ...printed } = JSON.parse(stdout) as { mib: number } & Record<string, unknown>;
    const less = "Lower limit, or pick messages with where.";
    const parts = "The answer holds more than 1,000,000 values, the most one request may take.";
    const deep = "The answer nests deeper than 32 levels, which no answer of the broker does.";
    expect(printed).toEqual({
      bun: null,
      serverVersion: "2.58.0",
      kinds: [
        ...["text", "bytes", "bytes as text", "bytes"],
        ...Array(3).fill("bytes, as the broker holds them"),
        ...[null, "text", "text", "text"],
      ],
      refused: [
        `${parts} ${less}`,
        deep,
        "answered",
        "The address answers with the status 500. Check Host and Port, and whether the broker is up.",
        `The answer is larger than 32 MiB. ${less}`,
        deep,
        parts,
      ],
    });
    console.log(`The hostile answers took ${mib} MiB more than the start.`);
    expect(mib).toBeLessThan(400);
  },
  BOUND_MS,
);
