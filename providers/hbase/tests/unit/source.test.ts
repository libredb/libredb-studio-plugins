import { expect, test } from "bun:test";
import { MARKED } from "../helpers/hbase-server";
import { callContext, refusalOf } from "../helpers/served";
import { session, type TestSession } from "../helpers/session";

async function parts({ provider, handle }: TestSession, path = ["default", "orders"]) {
  const source = await provider.objects?.source?.(handle, { path, kind: "table" }, callContext());
  return (source?.parts ?? []) as readonly { id: string; text?: string; unavailable?: string }[];
}
const region = (start: string, end: string, id = 1) => ({
  id,
  startKey: Buffer.from(start, "latin1").toString("base64"),
  endKey: Buffer.from(end, "latin1").toString("base64"),
  location: "server-1:16020",
  name: MARKED,
});

test("a table is its families with their settings, and its regions by their first key", async () => {
  const open = await session();
  (open.server.tables.get("orders") as { regions?: object[] }).regions = [region("\xff'", "", 2), region("", "\xff'")];
  const [schema, regions, ...none] = await parts(open);
  expect(none).toEqual([]);
  expect(JSON.parse(schema?.text ?? "")).toEqual({
    name: "orders",
    ColumnSchema: [
      { name: "d", VERSIONS: "3" },
      { name: "e", VERSIONS: "3" },
    ],
    IS_META: "false",
  });
  expect(JSON.parse(regions?.text ?? "")).toEqual({
    regions: [
      { id: 1, startKey: "", endKey: '"\\xFF\'"', location: "server-1:16020" },
      { id: 2, startKey: '"\\xFF\'"', endKey: "", location: "server-1:16020" },
    ],
  });
});

test("at most 1,000 regions are shown, and the others are counted", async () => {
  const open = await session();
  const all = Array.from({ length: 1_010 }, (_, at) => region(String(10_000 + at), String(10_001 + at), at));
  (open.server.tables.get("orders") as { regions?: object[] }).regions = all;
  const shown = JSON.parse((await parts(open))[1]?.text ?? "");
  expect([shown.regions.length, shown.regionsLeftOut]).toEqual([1_000, 10]);
});

test("regions that cannot be read leave the families, and a table that is gone is told", async () => {
  const open = await session();
  open.server.take = ({ path }) => (path.endsWith("/regions") ? { status: 500, body: MARKED } : undefined);
  const [schema, regions] = await parts(open);
  expect(schema?.text).toContain("ColumnSchema");
  expect(regions?.unavailable).toBe("The server answered with status 500.");
  expect(await refusalOf(parts(open, ["default", "gone"]))).toMatchObject({
    kind: "query",
    message: "There is no table of this name.",
  });
});
