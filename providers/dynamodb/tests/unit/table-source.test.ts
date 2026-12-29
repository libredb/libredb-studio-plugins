/** A table's source: its three parts, and what stands in the place of one the server does not answer. */
import { expect, test } from "bun:test";
import { SOURCE_CHARACTER_LIMIT } from "@libredb/provider-sdk/calls";
import { buildSync } from "esbuild";
import type { JsonObject } from "../../src/client";
import { readSource } from "../../src/table-source";
import { refused, scripted } from "../helpers/scripted";

const Table = { TableName: "t", ItemCount: 0 };

test("holds the server's own descriptions, indented, and where the sampled columns come from", async () => {
  const { send, requests } = scripted({
    DescribeTable: { Table },
    DescribeTimeToLive: { TimeToLiveDescription: { TimeToLiveStatus: "ENABLED" } },
  });
  const json = { language: "json", form: "partial", origin: "rendered" } as const;
  expect(await readSource(send, ["t"], "table")).toEqual({
    path: ["t"],
    kind: "table",
    parts: [
      { id: "table", label: "Table", text: '{\n  "TableName": "t",\n  "ItemCount": 0\n}', ...json },
      { id: "time-to-live", label: "Time to live", text: '{\n  "TimeToLiveStatus": "ENABLED"\n}', ...json },
      {
        id: "sampled",
        label: "Sampled attributes",
        unavailable:
          "The columns beside the keys come from a sample of at most 20 items, so an attribute few items have may be missing. A key that may not scan the table shows its declared attributes alone.",
        statement: true,
      },
    ],
  });
  expect(requests.map(({ body }) => body)).toEqual([{ TableName: "t" }, { TableName: "t" }]);
});

test("an expiry the key may not read, or the server does not know, is said in its place", async () => {
  for (const code of ["AccessDeniedException", "UnknownOperationException"]) {
    const { send } = scripted({ DescribeTable: { Table }, DescribeTimeToLive: refused(code, "DescribeTimeToLive") });
    // oxlint-disable-next-line no-await-in-loop -- one refusal after the other.
    const { parts } = await readSource(send, ["t"], "table");
    expect(parts[1]).toEqual({
      id: "time-to-live",
      label: "Time to live",
      unavailable: expect.stringContaining("DescribeTimeToLive"),
    } as never);
  }
});

test("a table that is not there, and any other failure, is thrown", async () => {
  const gone = refused("ResourceNotFoundException", "DescribeTable");
  await expect(readSource(scripted({ DescribeTable: gone, DescribeTimeToLive: {} }).send, ["t"], "table")).rejects.toBe(
    gone,
  );
  const failed = refused("InternalServerError");
  const { send } = scripted({ DescribeTable: { Table }, DescribeTimeToLive: failed });
  await expect(readSource(send, ["t"], "table")).rejects.toBe(failed);
});

/** The table's part of a source whose description is `table`. */
async function shown(table: JsonObject) {
  const { send } = scripted({ DescribeTable: { Table: table }, DescribeTimeToLive: {} });
  return (await readSource(send, ["t"], "table")).parts[0];
}

test("a description is indented up to 1,000,000 characters, and shown without indentation where it would take more", async () => {
  const entry = '{[,:]}\\"';
  const tableOf = (entries: number) => ({ a: Array.from({ length: entries }, () => entry), b: [], c: {}, d: [[1]] });
  const lengthOf = (entries: number) => JSON.stringify(tableOf(entries), null, 2).length;
  // The largest list whose indented form still fits: each entry adds the same.
  const count = 1 + Math.floor((SOURCE_CHARACTER_LIMIT - lengthOf(1)) / (lengthOf(2) - lengthOf(1)));
  expect(lengthOf(count)).toBeWithin(SOURCE_CHARACTER_LIMIT - 20, SOURCE_CHARACTER_LIMIT + 1);
  expect(await shown(tableOf(count))).toMatchObject({ text: JSON.stringify(tableOf(count), null, 2) });
  const compact = await shown(tableOf(count + 1));
  expect(compact).toMatchObject({ text: JSON.stringify(tableOf(count + 1)) });
  expect(compact).not.toHaveProperty("truncated");
});

test("a description longer than 1,000,000 characters without indentation is cut there, and says so", async () => {
  const table = { a: "x".repeat(SOURCE_CHARACTER_LIMIT) };
  expect(await shown(table)).toMatchObject({
    text: JSON.stringify(table).slice(0, SOURCE_CHARACTER_LIMIT),
    truncated: {
      limit: SOURCE_CHARACTER_LIMIT,
      reason: "the source read was bounded at 1,000,000 characters by its caller",
    },
  });
});

test("a small and deep description is shown in a process with a heap of 256 MB", async () => {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  const contents = `
    import { readSource } from "./table-source";
    const deep = JSON.parse("[".repeat(190) + Array(1_500_000).fill("0").join() + "]".repeat(190));
    const send = async () => ({ body: { Table: { deep }, TimeToLiveDescription: {} }, bytes: 0 });
    const { parts } = await readSource(send, ["t"], "table");
    process.stdout.write(JSON.stringify([parts[0].text.length, parts[0].truncated.limit]));
  `;
  const { outputFiles } = buildSync({
    stdin: { contents, resolveDir: new URL("../../src", import.meta.url).pathname, loader: "ts" },
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
  });
  const child = Bun.spawn([node, "--max-old-space-size=256", "--input-type=module", "-"], {
    stdin: outputFiles[0]?.contents ?? new Uint8Array(),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  expect({ stdout, exitCode }).toEqual({ stdout: "[1000000,1000000]", exitCode: 0 });
}, 40_000);
