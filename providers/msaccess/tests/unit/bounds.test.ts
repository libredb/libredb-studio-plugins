/**
 * The bounds on a large file and a damaged one. Each case runs the package in a child with a memory limit and a time of
 * its own, so a bound that is gone fails here and takes nothing of the machine.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { fixture } from "../helpers/fixtures";
import { builtReader, scriptedReader } from "../helpers/reader";
import { scratchFolder } from "../helpers/scratch";

const BOUND_MS = 60_000;
const HOST_MS = 30_000;
const folder = scratchFolder("bounds");
const HELPERS = path.join(import.meta.dir, "..", "helpers");
let program = "";

beforeAll(async () => {
  program = await builtReader();
});

/** Runs `body`, which is given `file` as an open `handle` of `provider` and answers a value, in a Node.js host. */
async function hosted(file: string, body: string, options: object = { program }): Promise<unknown> {
  const name = path.join(folder, `host-${Bun.hash(body + file)}`);
  writeFileSync(
    `${name}.ts`,
    `import { callContext, openContext, page, pull, refusalOf, resultOf, served } from ${JSON.stringify(path.join(HELPERS, "served.ts"))};
const provider = await served(${JSON.stringify(options)});
const { handle } = await provider.open(openContext(${JSON.stringify(file)}));
const execute = (statement, bound) => provider.console.execute(handle, { statement, page: bound }, callContext());
const answer = await (async () => { ${body} })();
await provider.close(handle, callContext());
console.log(JSON.stringify(answer));
`,
  );
  await build({
    entryPoints: [`${name}.ts`],
    outfile: `${name}.mjs`,
    bundle: true,
    format: "esm",
    platform: "node",
    // Only a test without a program of its own builds one.
    external: ["./reader"],
    logLevel: "warning",
  });
  const child = Bun.spawn(["node", "--max-old-space-size=128", `${name}.mjs`], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: HOST_MS,
    killSignal: "SIGKILL",
  });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ code: await child.exited, stderr }).toEqual({ code: 0, stderr: "" });
  return JSON.parse(stdout);
}

const PAGES = `
const sum = { rows: 0, wrong: 0, stated: 0 };
for (let offset = 0; ; offset += 50000) {
  const result = resultOf(await execute('{"read": "Many"}', page(50000, offset)));
  let done = false;
  let rows = 0;
  while (!done) {
    const batch = await pull(result, 500);
    for (const [at, [part, text]] of batch.rows.entries()) {
      if (part !== Math.floor((offset + rows + at) / 1000) || text !== "of part " + part) sum.wrong += 1;
    }
    rows += batch.rows.length;
    done = batch.done;
  }
  if (((await result.close())?.rowCount ?? result.rowCount) !== undefined) sum.stated += 1;
  sum.rows += rows;
  if (rows === 0) return { ...sum, mebibytes: Math.round(process.resourceUsage().maxRSS / 1024) };
}`;

test(
  "200,000 rows are read to their end by pages, and the host holds a page's part at a time",
  async () => {
    const read = (await hosted(fixture("many-rows.accdb"), PAGES)) as { mebibytes: number };
    expect(read).toMatchObject({ rows: 200_000, wrong: 0, stated: 0 });
    expect(read.mebibytes).toBeLessThan(200);
  },
  BOUND_MS,
);

describe("long values", () => {
  const SIZES = `const result = resultOf(await execute('{"read": "Photos"}', page(10)));
const sizes = [];
for (let done = false; !done;) {
  const batch = await pull(result, 500);
  sizes.push(...batch.rows.map(([, photo]) => photo.length));
  done = batch.done;
}
await result.close();
return sizes;`;

  test(
    "of 11 MiB are read",
    async () => {
      const eleven = 11 * 1_048_576;
      expect(await hosted(fixture("long-values.accdb"), SIZES)).toEqual([eleven, eleven, eleven]);
    },
    BOUND_MS,
  );

  test(
    "end a reader whose resident memory may not hold them, though its heap does",
    async () => {
      const refusal = await hosted(fixture("long-values.accdb"), `return refusalOf((async () => { ${SIZES} })());`, {
        program,
        limits: { residentMiB: 120 },
      });
      expect(refusal).toMatchObject({ kind: "query", message: expect.stringContaining("120 MiB in all") });
    },
    BOUND_MS,
  );

  test(
    "of 7,500,000 characters are put together in a time that grows with their length, not its square",
    async () => {
      const LENGTH = SIZES.replace("Photos", "Texts");
      const limits = { readMs: 4_000 };
      expect(await hosted(fixture("long-values.accdb"), LENGTH, { program, limits })).toEqual([7_500_000]);
    },
    BOUND_MS,
  );
});

describe("a damaged file", () => {
  const REFUSED = `return refusalOf(execute('{"read": "Many"}', page(200001)).then(async (answer) => {
  const result = resultOf(answer);
  for (let done = false; !done;) ({ done } = await pull(result, 500));
}));`;

  test(
    "that was cut in its middle ends the read with one sentence, not with fewer rows",
    async () => {
      const cut = path.join(folder, "cut.accdb");
      const bytes = readFileSync(fixture("many-rows.accdb"));
      writeFileSync(cut, bytes.subarray(0, Math.floor(bytes.length / 2 / 4096) * 4096));
      expect(await hosted(cut, REFUSED)).toMatchObject({
        kind: "query",
        message: expect.stringMatching(/^The file is damaged/),
      });
    },
    BOUND_MS,
  );

  test(
    "whose pages of rows are zeros ends too",
    async () => {
      const zeros = path.join(folder, "zeros.accdb");
      const bytes = readFileSync(fixture("many-rows.accdb"));
      writeFileSync(zeros, bytes.fill(0, Math.floor(bytes.length / 2 / 4096) * 4096));
      expect(await hosted(zeros, REFUSED)).toMatchObject({ kind: "query" });
    },
    BOUND_MS,
  );
});

describe("a reader", () => {
  const ASKED = `return refusalOf(execute('{"read": "Orders"}', page(501)));`;
  const opening = (work: string) =>
    scriptedReader(`asked(({ op }) => { if (op === "open") say({ tables: 1, linked: 0 }); else { ${work} } });`);

  test(
    "whose memory grows is ended by its own heap, and the host stays",
    async () => {
      const grows = opening("const kept = []; for (;;) kept.push(new Array(10_000).fill(kept.length));");
      const refusal = await hosted(fixture("orders-2019.accdb"), ASKED, { program: grows, limits: { heapMiB: 32 } });
      expect(refusal).toMatchObject({ message: expect.stringContaining("32 MiB") });
    },
    BOUND_MS,
  );

  test(
    "that does not come to an end is ended at the time of a read",
    async () => {
      const loops = opening("for (;;);");
      const refusal = await hosted(fixture("orders-2019.accdb"), ASKED, { program: loops, limits: { readMs: 300 } });
      expect(refusal).toMatchObject({ kind: "timeout", message: expect.stringContaining("0.3 seconds") });
    },
    BOUND_MS,
  );
});
