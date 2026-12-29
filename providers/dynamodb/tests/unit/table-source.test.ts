/** A table's source: its three parts, and what stands in the place of one the server does not answer. */
import { expect, test } from "bun:test";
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

test("a part is shown without indentation where indenting it would take more than 1,000,000 characters, and cut at as many", async () => {
  const deep = JSON.parse(`${"[".repeat(60)}${Array.from({ length: 20_000 }, () => "0").join()}${"]".repeat(60)}`);
  const long = { a: "x".repeat(1_000_000) };
  const { send } = scripted({
    DescribeTable: { Table: { deep } },
    DescribeTimeToLive: { TimeToLiveDescription: long },
  });
  const { parts } = await readSource(send, ["t"], "table");
  expect(parts[0]).toMatchObject({ id: "table", text: JSON.stringify({ deep }) });
  expect(parts[0]).not.toHaveProperty("truncated");
  expect(parts[1]).toMatchObject({
    id: "time-to-live",
    text: JSON.stringify(long).slice(0, 1_000_000),
    truncated: { limit: 1_000_000, reason: "the source read was bounded at 1,000,000 characters by its caller" },
  });
});
