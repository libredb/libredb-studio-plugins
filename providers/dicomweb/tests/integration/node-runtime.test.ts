/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, opens its record, reads studies and metadata, and is refused answers that would cost it its
 * memory. Each child is bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { PASSWORD } from "../helpers/credentials";
import { study } from "../helpers/elements";
import { type FakeServer, fakeServer, type Handler, refusing } from "../helpers/fake-server";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
const DEEP = 400_000;
/** What an answer without an end stops at, so a package that read on would fail here and not fill the machine. */
const ENDLESS_MIB = 128;

/** An answer of one instance, which holds `element` beside its UID. */
const holding = (element: string): Handler => ({
  body: `[{"00080018":{"vr":"UI","Value":["1.2.3"]},"00204000":${element}}]`,
});

const endless: Handler = (_, response) => {
  response.writeHead(200, { "content-type": "application/fhir+json" });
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

const WORDS = "\\".repeat(15 * MIB);
/** An element of just under the most values an answer may hold, each an item of one element. */
const MANY = `{"vr":"SQ","Value":[${'{"a":1},'.repeat(489_999)}{"a":1}]}`;

/** What the metadata of each of these studies is answered. */
const STUDIES: Readonly<Record<string, Handler>> = {
  "1.1": { body: `[${"[],".repeat(5 * MIB)}[]]` },
  // Deeper than a parse that calls itself for each level can go.
  "1.2": { body: `${"[".repeat(DEEP)}${"]".repeat(DEEP)}` },
  "1.3": endless,
  "1.4": refusing(500, WORDS),
  // Each of its characters is an escape, which the search for the credential has to read through.
  "1.5": holding(`{"vr":"LT","Value":[${JSON.stringify(WORDS)}]}`),
  "1.6": holding(MANY),
  "1.7": holding('{"vr":"LT","Value":["' + 'x\\"'.repeat(5 * MIB) + '",Infinity]}'),
};

let scratch = "";
let server: FakeServer;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "dicomweb-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
  const metadata = Object.entries(STUDIES).map(([uid, answer]) => [`GET /dicom-web/studies/${uid}/metadata`, answer]);
  server = await fakeServer({
    "GET /dicom-web/studies?StudyInstanceUID=2.25.0&limit=1": { body: [] },
    "GET /dicom-web/studies?PatientID=P-*&limit=200": { body: [study(1), study(2)] },
    "GET /dicom-web/studies?PatientID=P-*&limit=200&offset=1": { body: [study(2)] },
    ...Object.fromEntries(metadata),
  });
}, BOUND_MS);

afterAll(async () => {
  await server.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** How a child opens the record, as the host does after admission, and reads a page of it. */
const OPENS_A_CHILD = `
import { lookup } from "node:dns";
import { pathToFileURL } from "node:url";
const [, , entry, port, password] = process.argv;
const { default: { impl } } = await import(pathToFileURL(entry).href);
// What is left of a call is no whole number of milliseconds, and a timer of Node.js takes whole ones alone.
const context = () => ({
  deadline: Date.now() + 30000.5, signal: AbortSignal.timeout(30000), env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const { handle } = await impl.open({
  ...context(), engine: "dicomweb", connectionId: "node-runtime",
  connection: { host: "127.0.0.1", port: Number(port), apiPath: "/dicom-web", authMethod: "basic", user: "reader", password },
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
});
const page = { limit: 501, offset: 0 };
const read = async (statement) => {
  const { results: [result] } = await impl.console.execute(handle, { statement, page }, context());
  const { rows } = await result.next({ maxRows: 1000, maxBytes: 64000000, measure: () => 1 });
  await result.close();
  return rows;
};
const metadata = (uid) => read("/studies/" + uid + "/metadata");
const refusal = (work) => work.then(() => "answered", ({ message }) => message);
`;

const ENDS = `
await impl.close(handle, context());
console.log(JSON.stringify(said));
`;

/** Runs `program` in a Node.js child, and answers what it printed. */
async function printed(program: string, space = 256): Promise<unknown> {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  const file = path.join(scratch, "program.mjs");
  writeFileSync(file, `${OPENS_A_CHILD}${program}${ENDS}`);
  const entry = path.join(scratch, "out", "dist", "index.mjs");
  const child = Bun.spawn([node, `--max-old-space-size=${space}`, file, entry, String(server.port), PASSWORD], {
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
  return JSON.parse(stdout);
}

test(
  "the built bundle under Node.js opens a connection and reads rows, and refuses hostile answers",
  async () => {
    const reads = `
const ids = (await read("GET /studies?PatientID=P-*")).map((row) => row[1]);
const refused = [];
for (const uid of ["1.1", "1.3", "1.2"]) refused.push(await refusal(metadata(uid)));
const said = { bun: process.versions.bun ?? null, ids, refused };`;
    expect(await printed(reads)).toEqual({
      bun: null,
      ids: ["P-1", "P-2"],
      refused: [
        expect.stringContaining("larger than one answer may hold, 32 MiB or 1,000,000 values."),
        expect.stringContaining("larger than one answer may hold, 32 MiB or 1,000,000 values."),
        "The answer nests deeper than 200 levels, the most one request may take.",
      ],
    });
  },
  BOUND_MS,
);

test(
  "a text of 15 MiB is not quoted, and one of as many escapes is read in the same memory and a moment",
  async () => {
    const quotes = `
const refused = await refusal(metadata("1.4"));
const [row] = await metadata("1.5");
const said = [refused, row.at(-1).length];`;
    expect(await printed(quotes, 512)).toEqual([
      expect.stringContaining("left out because it is longer than"),
      15 * MIB,
    ]);
  },
  BOUND_MS,
);

test(
  "an instance of very many small values is read in little more memory than they take",
  async () => {
    const many = `
const [row] = await metadata("1.6");
const cell = row.at(-1);
const said = (typeof cell === "string" ? JSON.parse(cell) : cell).length;`;
    expect(await printed(many, 256)).toBe(490_000);
  },
  BOUND_MS,
);

test(
  "a number that is not finite behind a long text is found in the same memory",
  async () => {
    const odd = `
const [row] = await metadata("1.7");
const said = row.at(-1).at(-1);`;
    expect(await printed(odd, 256)).toBe("Infinity");
  },
  BOUND_MS,
);
