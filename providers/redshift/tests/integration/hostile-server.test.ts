/**
 * The built bundle against servers whose answers are broken or huge, under Node.js in a child process with 256 MiB of
 * heap. Each broken answer comes three ways: with more behind it, alone, and in two parts.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildPackage } from "../../build-steps.mjs";
import { type FakeOptions, fakeRedshift, type FakeServer, headOf, type Reply } from "../helpers/fake-redshift";
import type { HostileCase } from "../helpers/hostile-child";
import { BOUND, columns, complete, NO_COLUMNS, PARSED, ready, row, SUSPENDED } from "../helpers/messages";
import { runUnderNode } from "../helpers/node-child";

const BOUND_MS = 120_000;
const CHILD = path.join(import.meta.dir, "..", "helpers", "hostile-child.ts");
const servers: FakeServer[] = [];
let scratch = "";

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "redshift-hostile-"));
  await buildPackage({ outdir: path.join(scratch, "out"), metafile: undefined });
}, BOUND_MS);

afterAll(async () => {
  await Promise.all(servers.map((server) => server.stop()));
  rmSync(scratch, { recursive: true, force: true });
});

interface Wanted {
  readonly name: string;
  readonly options: FakeOptions;
  readonly call?: HostileCase["call"];
}

async function run(wanted: readonly Wanted[]): Promise<{ outcomes: Record<string, string>; peakMiB: number }> {
  const cases = await Promise.all(
    wanted.map(async ({ name, options, call = "execute" }): Promise<HostileCase> => {
      const server = await fakeRedshift(options);
      servers.push(server);
      return { name, port: server.port, call };
    }),
  );
  const bundle = pathToFileURL(path.join(scratch, "out", "dist", "index.mjs")).href;
  const limits = { heapMiB: 256, timeoutMs: 90_000 };
  return (await runUnderNode(CHILD, [bundle, JSON.stringify(cases)], limits)) as never;
}

const DESCRIBED = columns([["a"]]);
const MALFORMED = "The server's answer is not Redshift's protocol. Check Host and Port.";
const streams = "This statement streams data over the connection";

/** What stands in place of an answer behind Parse and Bind, and the sentence it ends with. */
const BROKEN: readonly (readonly [string, readonly Buffer[], string?])[] = [
  ["a length of 0", [headOf("C", 0)]],
  ["an unknown letter", [Buffer.from("q\0\0\0\x04", "latin1")]],
  ["a second Parse", [PARSED]],
  ["a second Bind", [BOUND]],
  ["a row before its columns", [row(["1"])]],
  ["a row of a statement without columns", [NO_COLUMNS, row([])]],
  ["a row with a cell too many", [DESCRIBED, row(["1", "2"])]],
  ["a cell longer than its row", [DESCRIBED, Buffer.from("D\0\0\0\x0a\0\x01\0\0\0\x09", "latin1")]],
  ["a second description", [DESCRIBED, DESCRIBED]],
  ["a description without its columns", [Buffer.from("T\0\0\0\x06\0\x05", "latin1")]],
  ["a tag without its end", [NO_COLUMNS, Buffer.from("C\0\0\0\x05A", "latin1")]],
  ["ready before the statement ended", [DESCRIBED, ready("I")]],
  ["ready with another status", [NO_COLUMNS, complete("X"), ready("Q")]],
  ["two statuses", [NO_COLUMNS, complete("X"), ready("II")]],
  ["a sign-in in the middle", [Buffer.from("R\0\0\0\x08\0\0\0\0", "latin1")]],
  ["an error without its end", [Buffer.from("E\0\0\0\x06Ma", "latin1")]],
  ["a page's end with content", [DESCRIBED, Buffer.from("s\0\0\0\x05x", "latin1")]],
  ["COPY from the client", [Buffer.from("G\0\0\0\x07\0\0\0", "latin1")], streams],
  ["COPY to the client", [Buffer.from("H\0\0\0\x07\0\0\0", "latin1")], streams],
];

test(
  "a broken answer ends the statement with one sentence, whichever way it comes, and never the process",
  async () => {
    const wanted = BROKEN.flatMap(([name, messages]) => {
      const bytes = Buffer.concat(messages);
      const middle = bytes.length - 2;
      const ways: Record<string, readonly Buffer[]> = {
        followed: [Buffer.concat([bytes, complete("SELECT"), ready("I")])],
        alone: [bytes],
        "in two parts": [bytes.subarray(0, middle), bytes.subarray(middle)],
      };
      return Object.entries(ways).map(([way, raw]) => ({
        name: `${name}, ${way}`,
        options: { answer: (): Reply => ({ raw }) },
      }));
    });
    const { outcomes } = await run(wanted);
    for (const [name, , sentence = MALFORMED] of BROKEN) {
      for (const way of ["followed", "alone", "in two parts"]) {
        const told = outcomes[`${name}, ${way}`];
        expect([name, way, told?.startsWith(sentence)]).toEqual([name, way, true]);
      }
    }
  },
  BOUND_MS,
);

const MIB = 1_048_576;
/** One row of a single cell of `size` bytes, in chunks of `chunk`. */
function* pieces(size: number, chunk: number): Generator<Buffer> {
  const whole = Buffer.concat([DESCRIBED, row(["x".repeat(size)]), complete("SELECT"), ready("I")]);
  for (let at = 0; at < whole.length; at += chunk) yield whole.subarray(at, at + chunk);
}
function* many(count: number, cell: string): Generator<string[]> {
  for (let index = 0; index < count; index += 1) yield [cell];
}

test(
  "what the server states takes no memory, and what it sends is bounded",
  async () => {
    const { outcomes, peakMiB } = await run([
      { name: "a row that states 4 GiB", options: { answer: () => ({ raw: [DESCRIBED, headOf("D", 0xffffffff)] }) } },
      { name: "a row past the bound", options: { answer: () => ({ raw: [DESCRIBED, headOf("D", 32 * MIB + 5)] }) } },
      {
        name: "a notice of 2 GiB",
        options: { answer: () => ({ raw: [headOf("N", 0x7fffffff)] }) },
      },
      {
        name: "31 MiB in chunks of 16 KiB",
        options: { answer: () => ({ raw: [...pieces(31 * MIB, 16_384)] }) },
      },
      {
        name: "a result of 1 GiB",
        options: { answer: () => ({ columns: [["a"]], rows: many(65_536, "x".repeat(16_384)) }) },
      },
      {
        name: "a list of millions",
        call: "containers",
        options: { answer: () => ({ columns: [["database_name"]], rows: many(3_000_000, "x") }) },
      },
      {
        name: "a list of long names",
        call: "containers",
        options: { answer: () => ({ columns: [["database_name"]], rows: many(4_000, "x".repeat(MIB / 8)) }) },
      },
    ]);
    const tooLarge = "One row of the result is larger than 32 MiB. Select fewer or narrower columns.";
    expect(outcomes).toEqual({
      "a row that states 4 GiB": tooLarge,
      "a row past the bound": tooLarge,
      "a notice of 2 GiB": MALFORMED,
      "31 MiB in chunks of 16 KiB": `1 rows, ${31 * MIB} characters`,
      "a result of 1 GiB": `65536 rows, ${1024 * MIB} characters`,
      "a list of millions": "The server lists more than 5000 of these, the most the tree shows.",
      "a list of long names": "The server's answer is larger than Studio reads for one view.",
    });
    expect(peakMiB).toBeLessThan(512);
  },
  BOUND_MS,
);

test(
  "a page that ends behind its columns is one",
  async () => {
    const { outcomes } = await run([
      { name: "suspended", options: { answer: () => ({ raw: [DESCRIBED, row(["1"]), SUSPENDED, ready("I")] }) } },
    ]);
    expect(outcomes).toEqual({ suspended: "1 rows, 1 characters" });
  },
  BOUND_MS,
);
