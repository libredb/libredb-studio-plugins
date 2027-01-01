/**
 * The package's built bundle under Node.js, as Studio's released image runs it, beside the Bun this suite runs under:
 * a child loads the bundle, signs in with each form in the clear and over TLS, searches, goes on with a page, stops a
 * run, and sees a server that goes away or answers what is no answer. The child is bounded in memory and in time.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import {
  BASE,
  type DirectoryEntry,
  entryAnswer,
  resultAnswer,
  type Script,
  type Sent,
  tlv,
} from "../helpers/ldap-server";
import { ANONYMOUS, PASSWORD, scripted, SIGN_IN } from "../helpers/line";
import { makeTlsMaterial } from "../helpers/tls-material";

const BOUND_MS = 60_000;
let scratch = "";

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "ldap-node-runtime-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
}, BOUND_MS);

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Opens as the host does after admission, with Node's own lookup as the egress service. */
const PROGRAM = `
import { lookup } from "node:dns";
import { pathToFileURL } from "node:url";
const [, , entry, given] = process.argv;
const { connection, tls, runs } = JSON.parse(given);
const { default: { impl } } = await import(pathToFileURL(entry).href);
const context = () => ({
  deadline: Date.now() + 20000, signal: AbortSignal.timeout(20000), env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const ended = (work) => work.catch(({ message }) => message);
const opened = await impl.open({
  ...context(), engine: "ldap", connectionId: "node-runtime", connection, tls,
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] },
  policy: { readOnly: false, sendsStatements: true, allowExternalFileAccess: false, refuseWrites: false, managed: false, literalSeedFile: false },
}).catch(({ message }) => ({ message }));
if (opened.handle === undefined) console.log(JSON.stringify({ refused: opened.message }));
else {
  const { handle } = opened;
  const run = async ([statement, limit = 500, offset = 0]) => {
    const { results: [result] } = await impl.console.execute(
      handle, { statement, page: { limit, offset }, runId: "one" }, context());
    const rows = [];
    for (let done = false; !done && rows.length < limit;) {
      const batch = await result.next({ maxRows: limit - rows.length, maxBytes: 1000000, measure: () => 1 });
      rows.push(...batch.rows);
      done = batch.done;
    }
    await result.close();
    return rows.map(([, value]) => value);
  };
  const answers = [];
  for (const each of runs) {
    const running = ended(run(each));
    if (each[0].includes("silent")) {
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
  /** Each a text with its limit and its offset. */
  readonly runs?: readonly (readonly [string, number?, number?])[];
}

/** What the program printed. It ends by itself, so no timer and no socket is left after the close. */
async function printed(script: Script, { connection = SIGN_IN, ...given }: Given = {}): Promise<unknown> {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  const server = await scripted(script);
  const file = path.join(scratch, "program.mjs");
  writeFileSync(file, PROGRAM);
  const entry = path.join(scratch, "out", "dist", "index.mjs");
  const all = { runs: [], ...given, connection: { host: "127.0.0.1", port: server.port, ...connection } };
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

const people = (count: number): readonly DirectoryEntry[] =>
  Array.from({ length: count }, (_, at) => ({
    dn: `uid=p${at},${BASE}`,
    attributes: { objectClass: ["person"], uid: [`p${at}`], userPassword: ["a-word-nobody-sees"] },
  }));
const FIRST = "ldapsearch '(uid=*)' uid";

test(
  "it signs in with each form, in the clear, with TLS and with StartTLS",
  async () => {
    const { ca, expired, otherCa, server: pair } = makeTlsMaterial();
    const verify = { mode: "verify-full", caCert: ca };
    const entries = people(1);
    const answered = { bun: null, answers: [["p0"]] };
    expect(await printed({ entries }, { runs: [[FIRST]] })).toEqual(answered);
    expect(await printed({ entries }, { runs: [[FIRST]], connection: ANONYMOUS })).toEqual(answered);
    for (const starts of [false, true]) {
      const start = starts ? { tlsStart: "starttls" } : {};
      const tls = { ...pair, starts };
      const certificate = { ...verify, clientCert: pair.cert, clientKey: pair.key };
      for (const [asking, given] of [
        [{}, { connection: { ...SIGN_IN, ...start }, tls: verify }],
        [{ ca }, { connection: { signIn: "certificate", ...start }, tls: certificate }],
      ] as const) {
        // oxlint-disable-next-line no-await-in-loop -- one child after another.
        expect(await printed({ entries, tls: { ...tls, ...asking } }, { runs: [[FIRST]], ...given })).toEqual(answered);
      }
      const other = { connection: { ...SIGN_IN, ...start }, tls: { ...verify, caCert: otherCa } };
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await printed({ tls }, other)).toEqual({ refused: expect.stringContaining("could not be verified") });
      const late = { connection: { ...SIGN_IN, ...start }, tls: verify };
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await printed({ tls: { ...expired, starts } }, late)).toEqual({
        refused: expect.stringContaining("is out of date, or not valid yet"),
      });
    }
    const refusing = ({ id, name }: Sent) =>
      name === "bind" ? resultAnswer(id, 0x61, { code: 49, text: PASSWORD }) : ("usual" as const);
    expect(await printed({ answers: refusing })).toEqual({
      refused: expect.stringMatching(/^The server refused User or Password\. The server says: (?!.*a-word-of-a-test)/),
    });
    expect(await printed({}, { tls: verify })).toEqual({ refused: expect.stringContaining("plain LDAP") });
  },
  BOUND_MS,
);

test(
  "it goes on with a page, stops a run and goes on after a connection that was lost",
  async () => {
    const answers = ({ filter }: Sent) => {
      const asked = filter.body.toString("latin1");
      return asked.includes("silent") ? "silent" : asked.includes("lost") ? "close" : "usual";
    };
    const runs = [
      [FIRST, 2],
      [FIRST, 2, 2],
      [FIRST, 2, 4],
      ["ldapsearch '(cn=silent)'"],
      ["ldapsearch '(cn=lost)'"],
      [FIRST, 1],
      ["ldapsearch '(userPassword=*)'"],
    ] as const;
    expect(await printed({ entries: people(5), answers }, { runs })).toEqual({
      bun: null,
      answers: [
        ["p0", "p1"],
        ["p2", "p3"],
        ["p4"],
        "The run was stopped.",
        "The server closed the connection.",
        ["p0"],
        expect.stringContaining("Nothing was sent."),
      ],
    });
  },
  BOUND_MS,
);

test(
  "an answer that is none ends its run in words, and the next one is answered",
  async () => {
    const broken: readonly ((id: number) => Buffer)[] = [
      (id) => resultAnswer(id + 1, 0x65),
      () => Buffer.from("HTTP/1.1 400 Bad Request\r\n\r\n"),
      () => Buffer.from("3080", "hex"),
      (id) => tlv(0x30, tlv(0x02, Buffer.from([id])), tlv(0x64, Buffer.from("04ff", "hex"))),
      (id) => Buffer.concat([resultAnswer(id, 0x61), entryAnswer(id, { dn: "cn=a", attributes: {} })]),
    ];
    for (const bytes of broken) {
      let isDone = false;
      const answers = ({ id, filter }: Sent) => {
        if (isDone || !filter.body.toString("latin1").includes("uid")) return "usual" as const;
        isDone = true;
        return bytes(id);
      };
      // oxlint-disable-next-line no-await-in-loop -- one child after another.
      expect(await printed({ entries: people(1), answers }, { runs: [[FIRST], [FIRST]] })).toEqual({
        bun: null,
        answers: ["This is no LDAP server, or its answer breaks the protocol. Check Host and Port.", ["p0"]],
      });
    }
  },
  BOUND_MS,
);
