/** A node as its source: the stored text as it is, its figures, and its access list without a hash. */
import { describe, expect, test } from "bun:test";
import { Nodes, type Planted } from "../helpers/nodes";
import { callContext, refusalOf } from "../helpers/served";
import { session } from "../helpers/session";
import type { Script } from "../helpers/zookeeper-server";
import { reply } from "../helpers/zookeeper-server";

type Part = Readonly<Record<string, unknown>>;

async function sourceOf(planted: Planted, script: Script = {}, path: readonly string[] = ["/a"]) {
  const open = await session({ nodes: new Nodes().plant("/a", planted), ...script });
  const answer = await open.provider.objects?.source?.(open.handle, { path, kind: "node" }, callContext());
  return { open, answer, parts: (answer?.parts ?? []) as unknown as readonly Part[] };
}
const data = async (planted: Planted): Promise<Part | undefined> => (await sourceOf(planted)).parts[0];
const refusing = (names: readonly string[], code: number): Script => ({
  answers: ({ name, path, xid }) => (path === "/a" && names.includes(name) ? reply(xid, code) : "usual"),
});

describe("the data", () => {
  test("that is text is shown unchanged", async () => {
    const stored = { id: "data", label: "Data", form: "complete", origin: "stored" };
    expect(await data({ data: '{ "a":1.0,\n"b":[]}' })).toEqual({
      ...stored,
      text: '{ "a":1.0,\n"b":[]}',
      language: "json",
    });
    expect(await data({ data: "host=a\nport=1\n" })).toEqual({
      ...stored,
      text: "host=a\nport=1\n",
      language: "text",
    });
  });

  test("that is none, empty, blank or bytes is told as such", async () => {
    expect(await data({ data: null })).toEqual({
      id: "data",
      label: "Data",
      unavailable: "This node has no data.",
      statement: true,
    });
    expect(await data({ data: "" })).toMatchObject({ unavailable: "The data of this node is empty." });
    const json = async (planted: Planted) => JSON.parse(String((await data(planted))?.text));
    expect(await json({ data: " \n" })).toEqual({ encoding: "utf8", value: " \n", dataLength: 2 });
    expect(await json({ data: Buffer.from([255, 0]) })).toEqual({ encoding: "base64", value: "/wA=", dataLength: 2 });
  });

  test("that is longer than the host shows is cut there, and marked", async () => {
    const part = await data({ data: "a".repeat(1_500_000) });
    expect(String(part?.text)).toHaveLength(1_000_000);
    expect(part?.truncated).toMatchObject({ limit: 1_000_000 });
    expect((await data({ data: JSON.stringify("a".repeat(1_500_000)) }))?.language).toBe("text");
  });
});

test("the figures and the access list are JSON, and hold no hash", async () => {
  const access = [
    [31, "digest", "ann:a-hash-of-a-test"],
    [1, "world", "anyone"],
  ] as const;
  const { parts, answer } = await sourceOf({ data: "x", access });
  expect(JSON.parse(String(parts[1]?.text))).toMatchObject({ path: "/a", version: 0, dataLength: 1 });
  expect(JSON.parse(String(parts[2]?.text))).toEqual([
    { scheme: "digest", id: "ann", permissions: "cdrwa" },
    { scheme: "world", id: "anyone", permissions: "r" },
  ]);
  expect(JSON.stringify(answer)).not.toContain("a-hash-of-a-test");
});

test("a part that may not be read says so, and the others are shown", async () => {
  const { parts } = await sourceOf({ data: "x" }, refusing(["getData"], -102));
  expect(parts[0]).toEqual({ id: "data", label: "Data", unavailable: "This sign-in may not read /a." });
  expect(parts[1]).toHaveProperty("text");
  const list = await sourceOf({ data: "x" }, refusing(["getAcl"], -102));
  expect(list.parts[2]).toMatchObject({ unavailable: "This sign-in may not read the access list of /a." });
});

test("a node none of which may be read, or that is not there, is a failure", async () => {
  const all = ["getData", "exists", "getAcl"];
  expect(await refusalOf(sourceOf({}, refusing(all, -102)))).toEqual({
    kind: "permission",
    message: "This sign-in may not read /a.",
  });
  for (const name of all) {
    // oxlint-disable-next-line no-await-in-loop -- one server after another.
    expect(await refusalOf(sourceOf({}, refusing([name], -101)))).toEqual({
      kind: "query",
      message: "The node /a does not exist.",
    });
  }
});

test("a path that is none is refused before anything is sent", async () => {
  for (const path of [["a"], ["/a/"], ["/a", "b"]]) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect((await refusalOf(sourceOf({}, {}, path))).kind).toBe("refused-before-send");
  }
});
