/**
 * The package's build, `node build.mjs`: one ES module holding the package, the SDK and the LibreDB driver
 * (`@libredb/libredb`, pure ESM, MIT), so no channel copies the driver beside Studio by hand; beside it the notices,
 * which carry the driver's licence, and the built-in sample.
 *
 * The bundle is built once, into a temporary directory, by the same function the CLI runs; the CLI's argument
 * refusals run `node build.mjs` itself in a child, since they end its process, and a `node` child imports the built
 * entry and opens a store through the record, as production runs the package under Node.js. The real build takes a
 * second or two, so each test that waits on it carries an explicit bound.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Database, doc, kv, open } from "@libredb/libredb";
import { buildPackage, DRIVER_PACKAGE, refuseDependencies, USAGE } from "../../build-steps.mjs";
import { isSdkInput } from "../../notices.mjs";
import manifest from "../../libredb-provider.json" with { type: "json" };

const PACKAGE = path.resolve(import.meta.dir, "../..");
const BUILTINS = new Set(builtinModules);
const BUILD_BOUND_MS = 120_000;

let scratch = "";
let bundle = "";
let inputs: string[] = [];
/** The bundle's static imports, as esbuild recorded them: a minified bundle puts no import on a line of its own. */
let imported: string[] = [];
let notices = "";

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "libredb-build-"));
  const metafile = path.join(scratch, "meta.json");
  await buildPackage({ outdir: path.join(scratch, "out"), metafile });
  bundle = readFileSync(path.join(scratch, "out", "dist", "index.mjs"), "utf8");
  const written = JSON.parse(readFileSync(metafile, "utf8")) as {
    inputs: Record<string, unknown>;
    outputs: Record<string, { imports: { path: string; kind: string; external?: boolean }[] }>;
  };
  inputs = Object.keys(written.inputs);
  imported = Object.values(written.outputs).flatMap((output) =>
    output.imports.filter((edge) => edge.external === true).map((edge) => edge.path),
  );
  notices = readFileSync(path.join(scratch, "out", "THIRD_PARTY_NOTICES.txt"), "utf8");
}, BUILD_BOUND_MS);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** Every file under `directory`, as POSIX paths relative to it. */
function filesUnder(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();
}

describe("the build", () => {
  test(
    "the build writes one ES module with no createRequire, no file read by URL and no import but Node's built-ins",
    () => {
      expect(filesUnder(path.join(scratch, "out"))).toEqual([
        "THIRD_PARTY_NOTICES.txt",
        "dist/index.mjs",
        "sample/sample.libredb",
      ]);
      expect(bundle).not.toContain("createRequire");
      expect(bundle).not.toContain("import.meta.url");
      expect(bundle).not.toContain("typeof require");
      // No module name computed at run time: every require() and import() the bundle calls names a string.
      expect(bundle.match(/\brequire\(\s*[^"'`\s)]/g)).toBeNull();
      expect(bundle.match(/\bimport\(\s*[^"'`\s)]/g)).toBeNull();
      expect(imported.length).toBeGreaterThan(0);
      expect(imported.filter((name) => !BUILTINS.has(name.replace(/^node:/, "")))).toEqual([]);
    },
    BUILD_BOUND_MS,
  );

  test(
    "the build writes the sample's asset the manifest names, byte for byte the package's, its digest and size the manifest's",
    () => {
      const sample = manifest.engines[0]?.sample;
      if (sample === undefined) throw new Error("The manifest states no sample.");
      const built = readFileSync(path.join(scratch, "out", sample.asset));
      expect(built.equals(readFileSync(path.join(PACKAGE, sample.asset)))).toBe(true);
      expect({ sha256: createHash("sha256").update(built).digest("hex"), bytes: built.length }).toEqual({
        sha256: sample.sha256,
        bytes: sample.bytes,
      });
    },
    BUILD_BOUND_MS,
  );

  test(
    "the bundle carries the LibreDB driver and nothing else from under node_modules, and a build that would is refused naming each package",
    () => {
      const carried = new Set(
        inputs
          .filter((input) => input.includes("node_modules/") && !isSdkInput(input))
          .map((input) =>
            input
              .slice(input.lastIndexOf("node_modules/") + "node_modules/".length)
              .split("/")
              .slice(0, 2)
              .join("/"),
          ),
      );
      expect([...carried]).toEqual([DRIVER_PACKAGE]);
      // The driver's Node.js entry is bundled, never its browser build.
      expect(inputs.some((input) => input.endsWith("@libredb/libredb/dist/index.js"))).toBe(true);
      expect(inputs.some((input) => input.endsWith("@libredb/libredb/dist/browser.js"))).toBe(false);
      expect(() =>
        refuseDependencies({
          inputs: { "src/index.ts": {}, "../../node_modules/left-pad/index.js": {} },
        }),
      ).toThrow("left-pad");
      expect(() => refuseDependencies({ inputs: { "src/index.ts": {} } })).toThrow(DRIVER_PACKAGE);
      // Held out of order, the packages outside the driver are named in UTF-16 code unit order: "@" and capitals
      // before lower case and "\u00e9" after "z", where a locale-aware order would not.
      const extra = ["zod", "\u00e9lan", "JSONStream", "@scope/kit"].map(
        (name) => `../../node_modules/${name}/index.js`,
      );
      expect(() =>
        refuseDependencies({ inputs: Object.fromEntries(["src/index.ts", ...extra].map((input) => [input, {}])) }),
      ).toThrow("The bundle would carry @scope/kit, JSONStream, zod, \u00e9lan, outside the driver");
    },
    BUILD_BOUND_MS,
  );

  test(
    "THIRD_PARTY_NOTICES.txt names the package and the SDK as LibreDB's, and the driver with its version, licence and licence text",
    () => {
      expect(notices).toStartWith("Third-party notices for @libredb/provider-libredb\n");
      expect(notices).toContain("@libredb/provider-sdk");
      expect(notices).toContain("@libredb/libredb@0.4.0 (MIT)");
      expect(notices).toContain("\nLICENSE:\n");
    },
    BUILD_BOUND_MS,
  );

  test(
    "a node child imports the built entry and opens, writes and reads a temporary store through the record",
    () => {
      const node = Bun.which("node");
      if (node === null) throw new Error("node is not on PATH: production runs the package under Node.js");
      const program = path.join(scratch, "program.mjs");
      writeFileSync(
        program,
        `
import { pathToFileURL } from "node:url";
const [, , entry, file] = process.argv;
// A URL, not the path: on Windows an absolute path is not an import specifier.
const { default: record } = await import(pathToFileURL(entry).href);
const context = () => ({ deadline: Date.now() + 30000, signal: AbortSignal.timeout(30000), env: { get: () => undefined } });
const policy = { readOnly: false, sendsStatements: true, allowExternalFileAccess: true, refuseWrites: false, managed: false, literalSeedFile: false };
const { handle } = await record.impl.open({
  ...context(), engine: "libredb", connectionId: "node-runtime", connection: { database: file }, admittedFile: file,
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] }, policy,
});
const run = async (statement) => {
  const answer = await record.impl.console.execute(handle, { statement, page: { unlimited: true } }, context());
  const [result] = answer.results;
  const batch = await result.next({ maxRows: 1000, maxBytes: 1000000, measure: () => 1 });
  return batch.rows;
};
await run("put users:1 Ada");
const rows = await run("get users:1");
await record.impl.close(handle, context());
process.stdout.write(JSON.stringify({ runtime: typeof process.versions.bun, rows }) + "\\n");
`,
      );
      const run = Bun.spawnSync(
        [node, program, path.join(scratch, "out", "dist", "index.mjs"), path.join(scratch, "node.libredb")],
        {
          stdout: "pipe",
          stderr: "pipe",
          timeout: 60_000,
        },
      );
      expect(run.stderr.toString()).toBe("");
      expect(run.exitCode).toBe(0);
      expect(JSON.parse(run.stdout.toString().trim())).toEqual({ runtime: "undefined", rows: [["users:1", "Ada"]] });
    },
    BUILD_BOUND_MS,
  );

  // A heap that runs out ends the process, so each store is opened in a node child of its own, under a heap of 48 MB:
  // Studio stands or falls with it the same way.
  const HEAP_PROGRAM = `
import { pathToFileURL } from "node:url";
const [, , entry, file, ...asked] = process.argv;
const { default: record } = await import(pathToFileURL(entry).href);
const context = () => ({ deadline: Date.now() + 30000, signal: AbortSignal.timeout(30000), env: { get: () => undefined } });
const policy = { readOnly: false, sendsStatements: true, allowExternalFileAccess: true, refuseWrites: false, managed: false, literalSeedFile: false };
let handle;
let said = await record.impl.open({
  ...context(), engine: "libredb", connectionId: "heap", connection: { database: file }, admittedFile: file,
  egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] }, policy,
}).then((answer) => { handle = answer.handle; return "opened"; }, (error) => error.message);
const read = async (session, request) => {
  const { results: [source], pageApplied } = await record.impl.console.execute(session, request, context());
  let rows = 0;
  for (let done = false; !done; ) {
    const batch = await source.next({ maxRows: 1000000, maxBytes: 1048576, measure: (row) => row[0].length + row[1].length });
    rows += batch.rows.length;
    done = batch.done;
  }
  await source.close();
  return ": " + rows + " rows, page applied: " + pageApplied;
};
const agentRead = async (statement) => {
  const agent = await record.impl.open({
    ...context(), engine: "libredb", connectionId: "agent", connection: { database: file }, admittedFile: file,
    egress: { blocksPrivateHosts: false, source: "default" }, trust: { certificates: [] }, policy: { ...policy, readOnly: true },
  });
  return read(agent.handle, { statement, page: { unlimited: true }, readOnly: { budget: { maxRows: 1000, maxBytes: 1048576 } } });
};
for (const what of asked) {
  const answer = what === "tree"
    ? record.impl.objects.tree(handle, { action: "count", container: [] }, context())
    : what.startsWith("put ")
      ? record.impl.console.execute(handle, { statement: what, page: { unlimited: true } }, context())
      : what.startsWith("prefix ")
        ? read(handle, { statement: what, page: { limit: 501, offset: 0 } })
        : what.startsWith("agent ")
          ? agentRead(what.slice("agent ".length))
          : record.impl.monitoring.panel(handle, { panel: what }, context());
  said += await answer.then((rows) => ", " + what + (typeof rows === "string" ? rows : ""), (error) => ", " + what + ": " + error.message);
}
process.stdout.write(said, () => process.exit(0));
`;

  /** The store `write` fills, opened by the built package in a node child under a heap of `heap` MB, then what is `asked`. */
  async function underSmallHeap(name: string, write: (db: Database) => void, heap = 48, asked: string[] = []) {
    const node = Bun.which("node");
    if (node === null) throw new Error("node is not on PATH: production runs the package under Node.js");
    const program = path.join(scratch, "heap.mjs");
    writeFileSync(program, HEAP_PROGRAM);
    const file = path.join(scratch, name);
    const db = open({ path: file });
    write(db);
    db.close();
    const child = Bun.spawn(
      [
        node,
        `--max-old-space-size=${heap}`,
        "--max-semi-space-size=1",
        program,
        path.join(scratch, "out", "dist", "index.mjs"),
        file,
        ...asked,
      ],
      { stdout: "pipe", stderr: "pipe", timeout: 60_000 },
    );
    const answer = await new Response(child.stdout).text();
    return { exitCode: await child.exited, answer: answer.replace(file, name) };
  }

  test(
    "under a small heap a store with too many records is refused and the process lives on, while one that fits opens",
    async () => {
      const openUnderSmallHeap = (name: string, records: number, keyLength: number, value = "v", commit = records) =>
        underSmallHeap(name, (db) => {
          for (let first = 0; first < records; first += commit) {
            db.transact((tx) => {
              for (let i = first; i < first + commit; i += 1)
                tx.set(Buffer.from(String(i).padStart(keyLength, "0")), Buffer.from(value));
            });
          }
        });
      const [many, pieces, fits, longKeys] = await Promise.all([
        openUnderSmallHeap("many.libredb", 200_000, 8),
        // 26 MB in short commits, which the kernel reads in pieces: no piece alone holds too many records.
        openUnderSmallHeap("pieces.libredb", 120_000, 8, "v".repeat(200), 1_000),
        openUnderSmallHeap("fits.libredb", 20_000, 8),
        // 60 MB of keys, more than the whole heap: they are in no one's way as long as the count does not keep them.
        openUnderSmallHeap("long-keys.libredb", 1_000, 60_000),
      ]);
      expect(many.exitCode).toBe(0);
      expect(many.answer).toMatch(
        /^many\.libredb holds about (199|200),\d{3} records, and LibreDB keeps every one of them in memory\. That takes about 114\.4\d MB, and this server has 25\.5 MB left for LibreDB files\. The operator makes room by starting Studio with --max-old-space-size=229 in NODE_OPTIONS\. That is reckoned from the first 22% of the file; where the rest writes the same records again, less is enough\.$/,
      );
      expect(pieces.exitCode).toBe(0);
      expect(pieces.answer).toMatch(
        /^pieces\.libredb holds about (119|120),\d{3} records, and LibreDB keeps every one of them in memory\. That takes about 68\.\d\d MB, and this server has 25\.5 MB left/,
      );
      expect(fits).toEqual({ exitCode: 0, answer: "opened" });
      expect(longKeys).toEqual({ exitCode: 0, answer: "opened" });
    },
    BUILD_BOUND_MS,
  );

  /** 12,000 documents with one character beyond Latin-1, for which V8 takes two bytes a character: 36 MB, were all read. */
  const manyNotes = (db: Database): void =>
    db.transact((tx) => {
      const text = "\u20ac".padEnd(1_500, "x");
      for (let i = 0; i < 12_000; i += 1) tx.set(Buffer.from(`notes:${i}`), Buffer.from(JSON.stringify({ text })));
    });

  test(
    "a store that opens under a small heap can be looked at: the tree and the panels keep no second copy of it",
    async () => {
      const looked = await underSmallHeap("looked-at.libredb", manyNotes, 48, ["tree", "overview", "tables"]);
      expect(looked.exitCode).toBe(0);
      expect(looked.answer).toStartWith("opened, tree, overview, tables: LibreDB keeps no row counter");
    },
    BUILD_BOUND_MS,
  );

  test(
    "a page of a collection makes the rows of the page, not those of the collection",
    async () => {
      expect(await underSmallHeap("page.libredb", manyNotes, 48, ["prefix notes:"])).toEqual({
        exitCode: 0,
        answer: "opened, prefix notes:: 501 rows, page applied: true",
      });
    },
    BUILD_BOUND_MS,
  );

  test(
    "an agent's read past its budget is refused before the rest of the collection is read",
    async () => {
      const read = await underSmallHeap("agent.libredb", manyNotes, 48, ["agent prefix notes:"]);
      expect(read.exitCode).toBe(0);
      // 1,000 rows of 1.5 KB take more than 1 MiB, so the bytes are what ends it.
      expect(read.answer).toMatch(
        /^opened, agent prefix notes:: Read-only execution exceeded the byte budget: \d+ bytes > 1048576 allowed$/,
      );
    },
    BUILD_BOUND_MS,
  );

  test(
    "names of 60 MB together leave the tree standing, and the tables panel says why it counts none of them",
    async () => {
      const looked = await underSmallHeap(
        "names.libredb",
        (db) =>
          db.transact((tx) => {
            for (let i = 0; i < 1_000; i += 1) tx.set(Buffer.from(String(i).padStart(60_000, "0")), Buffer.from("v"));
          }),
        48,
        ["tree", "tables"],
      );
      expect(looked.exitCode).toBe(0);
      expect(looked.answer).toStartWith("opened, tree, tables: LibreDB keeps no row counter");
      expect(looked.answer).toContain("that scan stops at 4 MB of names, which this database exceeds");
    },
    BUILD_BOUND_MS,
  );

  test(
    "a put that is refused for one text among many documents makes no second copy of them to find it",
    async () => {
      const text = "\u20ac".padEnd(1_500, "x");
      const put = `put notes:new '{"email":"new@x.io"}'`;
      const refused = await underSmallHeap(
        "one-text.libredb",
        (db) => {
          db.transact((tx) => {
            for (let i = 0; i < 12_000; i += 1)
              tx.set(Buffer.from(`notes:${i}`), Buffer.from(JSON.stringify({ email: `${i}@x.io`, text })));
          });
          doc(db, "notes").createIndex("email", { unique: true });
          kv(db).set("notes:5000", "no JSON");
        },
        48,
        [put],
      );
      expect(refused.exitCode).toBe(0);
      expect(refused.answer).toStartWith(`opened, ${put}: What notes:5000 holds is no JSON, so the unique indexes`);
    },
    BUILD_BOUND_MS,
  );

  test(
    "a store of which most keys were deleted again fits the heap the guard reckons for it",
    async () => {
      // The kernel keeps up to 128 records in one array. Here every array was full once and holds one or two at the end.
      const LIVE = 15_360;
      const sparse = await underSmallHeap(
        "sparse.libredb",
        (db) => {
          const key = (i: number, tail = "") => Buffer.from(`log:${String(i).padStart(10, "0")}${tail}`);
          const PER = 64;
          // Few at a time, since the guard counts the most that is live at once.
          const ROUND = 32 * PER;
          for (let first = 0; first < LIVE * PER; first += ROUND) {
            const each = (body: (i: number) => void) => {
              for (let i = first; i < first + ROUND; i += 1) body(i);
            };
            db.transact((tx) => each((i) => tx.set(key(i), Buffer.from("v"))));
            db.transact((tx) => each((i) => i % PER === 1 && tx.set(key(i, "+"), Buffer.from("v"))));
            db.transact((tx) =>
              each((i) => {
                if (i % PER === 1) tx.delete(key(i, "+"));
                if (i % PER !== 0) tx.delete(key(i));
              }),
            );
          }
        },
        18,
      );
      expect(sparse).toEqual({ exitCode: 0, answer: "opened" });
    },
    BUILD_BOUND_MS,
  );

  test.each([
    ["no argument", []],
    ["a relative --outdir", ["--outdir", "out"]],
    ["a relative --metafile", ["--outdir", path.join(tmpdir(), "libredb-build-unused"), "--metafile", "meta.json"]],
    [
      "an argument outside --outdir and --metafile",
      ["--outdir", path.join(tmpdir(), "libredb-build-unused"), "--minify"],
    ],
  ])(
    "an argument outside --outdir and --metafile, or a relative directory, prints the usage and exits 2: %s",
    (_label, args) => {
      const node = Bun.which("node");
      if (node === null) throw new Error("node is not on PATH: the package's build runs under Node.js");
      const run = Bun.spawnSync([node, "build.mjs", ...args], { cwd: PACKAGE, stdout: "pipe", stderr: "pipe" });
      expect(run.exitCode).toBe(2);
      expect(run.stderr.toString().trim()).toBe(USAGE);
      expect(run.stdout.toString()).toBe("");
    },
    30_000,
  );
});
