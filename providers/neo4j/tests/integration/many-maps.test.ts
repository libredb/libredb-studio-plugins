/**
 * Rows of very many maps and byte arrays, read over the real driver by a child under Node.js with 160 MiB of old space
 * (tests/helpers/many-maps.ts). As values such maps take up to a hundred times what the server sent, and one that is told
 * of a number as its key without knowing the others takes room for every smaller number.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import path from "node:path";

let bundle: Blob;
beforeAll(async () => {
  const { outputs } = await Bun.build({
    entrypoints: [path.join(import.meta.dir, "../helpers/many-maps.ts")],
    target: "node",
    external: ["neo4j-driver-lite"],
  });
  bundle = outputs[0]!;
});

interface Read {
  readonly key: string;
  readonly count: number;
  readonly cells?: number;
  readonly results?: number;
  readonly way: "read" | "run";
}

/** What the child shows of the last row it read, or how it ended. */
async function shown({ key, count, cells = 1, results = 1, way }: Read): Promise<unknown> {
  const child = Bun.spawn(
    [
      "node",
      "--expose-gc",
      "--max-old-space-size=160",
      "--input-type=module",
      "-",
      key,
      ...[count, cells, results].map(String),
      way,
    ],
    { cwd: path.join(import.meta.dir, "../.."), stdin: bundle, stdout: "pipe", stderr: "ignore", timeout: 20_000 },
  );
  const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return code === 0 ? JSON.parse(text) : `the child ended with ${code}`;
}

describe("rows of very many maps and byte arrays", () => {
  test.each<Read>([
    { key: "1000", count: 90_000, way: "read" },
    { key: "1000", count: 90_000, way: "run" },
    // Of one person each, while the others wait.
    { key: "34", count: 110_000, results: 10, way: "read" },
    { key: "34", count: 110_000, results: 10, way: "run" },
  ])(
    "are read in little memory: %j",
    async (read) => {
      const map = { [read.key]: 1 };

      expect(await shown(read)).toEqual([[read.count, map, map]]);
    },
    30_000,
  );

  test.each([
    { key: "34", count: 90_000, cells: 8, item: { "34": 1 } },
    { key: "bytes", count: 30_000, cells: 24, item: Array.from({ length: 16 }, () => 0) },
  ])(
    "lose the largest cells of a row that would take too much, with their sizes in their place: $key",
    async ({ item, ...row }) => {
      const cells = (await shown({ ...row, way: "read" })) as unknown[];

      expect(cells).toHaveLength(row.cells);
      expect(cells[0]).toEqual([row.count, item, item]);
      expect(cells.at(-1)).toMatch(/^<value too large: more than \d+ bytes>$/);
    },
    30_000,
  );
});
