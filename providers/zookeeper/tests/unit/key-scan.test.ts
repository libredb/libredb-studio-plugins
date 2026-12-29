/** The Keys panel: one level at a time, its folders, its pages and what is refused before anything is sent. */
import { describe, expect, test } from "bun:test";
import { type Entry, Nodes } from "../helpers/nodes";
import { refusalOf } from "../helpers/served";
import { type ScanAnswer, session, type TestSession } from "../helpers/session";

const CLOSED: readonly Entry[] = [[30, "world", "anyone"]];

const tree = (): Nodes =>
  new Nodes()
    .plant("/app")
    .plant("/app/a")
    .plant("/app/b", { owner: BigInt(5) })
    .plant("/app/c")
    .plant("/app/c/deep")
    .plant("/app/closed", { access: CLOSED })
    .plant("/apple");

async function walk(open: TestSession, pattern: string, count: number): Promise<readonly ScanAnswer[]> {
  const pages: ScanAnswer[] = [];
  for (let cursor = "0"; pages.length === 0 || cursor !== "0";) {
    // oxlint-disable-next-line no-await-in-loop -- a page follows the one before it.
    const page = await open.scan({ pattern, count, cursor });
    pages.push(page);
    ({ cursor } = page);
  }
  return pages;
}

describe("a level", () => {
  test("begins with the root as its one folder, and nothing is asked", async () => {
    const open = await session({ nodes: tree() });
    expect(await open.scan({})).toEqual({ keys: [], prefixes: ["/"], types: {}, total: 0, cursor: "0" });
    expect(open.asked()).toEqual([]);
  });

  test("tells each child as a key, and one with children as a folder as well", async () => {
    const open = await session({ nodes: tree() });
    expect(await open.scan({ pattern: "/app/" })).toEqual({
      keys: ["/app/a", "/app/b", "/app/c", "/app/closed"],
      prefixes: ["/app/c/"],
      types: { "/app/a": "node", "/app/b": "ephemeral", "/app/c": "node", "/app/closed": "no READ" },
      total: 0,
      cursor: "0",
    });
    const root = await open.scan({ pattern: "/" });
    expect([root.keys, root.prefixes]).toEqual([["/app", "/apple", "/zookeeper"], ["/app/"]]);
  });

  test("is filtered by a name that is half written", async () => {
    const open = await session({ nodes: tree() });
    expect((await open.scan({ pattern: "/app/c" })).keys).toEqual(["/app/c", "/app/closed"]);
    expect((await open.scan({ pattern: "/app/x" })).keys).toEqual([]);
    expect(open.asked().filter((name) => name === "exists")).toHaveLength(2);
  });

  test.each([2, 3, 4, 5, 6])("is read in pages of %d without a gap or a repetition", async (count) => {
    const open = await session({ nodes: tree() });
    const pages = await walk(open, "/app/", count);
    expect(pages.flatMap(({ keys }) => keys)).toEqual(["/app/a", "/app/b", "/app/c", "/app/closed"]);
    expect(pages.flatMap(({ prefixes }) => prefixes)).toEqual(["/app/c/"]);
    for (const { keys, prefixes = [] } of pages) expect(keys.length + prefixes.length).toBeLessThanOrEqual(count);
  });

  test("counts the names Studio cannot write, once over its pages", async () => {
    const nodes = tree().plant("/app/a\ufffd").plant("/app/b\ue000").plant("/app/zz");
    const open = await session({ nodes });
    const pages = await walk(open, "/app/", 2);
    expect(pages.reduce((sum, { skipped }) => sum + (skipped?.count ?? 0), 0)).toBe(2);
    expect(pages.flatMap(({ keys }) => keys)).toHaveLength(5);
    expect(open.asked()).not.toContain("getData");
  });

  test("counts a name behind the cut of a page on the next page alone", async () => {
    const nodes = new Nodes().plant("/p").plant("/p/a").plant("/p/a/x").plant("/p/b").plant("/p/b/x");
    const pages = await walk(await session({ nodes: nodes.plant("/p/b\ue000") }), "/p/", 3);
    expect(pages.map(({ keys, skipped }) => [keys, skipped?.count])).toEqual([
      [["/p/a"], undefined],
      [["/p/b"], 1],
    ]);
  });

  test("that may not be read or is not there is a failure", async () => {
    const open = await session({ nodes: tree() });
    expect(await refusalOf(open.scan({ pattern: "/app/closed/" }))).toEqual({
      kind: "permission",
      message: "This sign-in may not read /app/closed.",
    });
    expect((await refusalOf(open.scan({ pattern: "/no/" }))).message).toBe("The node /no does not exist.");
  });
});

describe("before anything is sent", () => {
  const after = (name: string) => `after:${Buffer.from(name).toString("base64url")}`;
  const mark = "This page mark was not written for this level. Open the node again. Nothing was sent.";
  test.each([
    [{ level: false }, "ZooKeeper is listed one level at a time. Nothing was sent."],
    [{ pattern: "app" }, "A path begins with /. Nothing was sent."],
    [{ pattern: "/app//" }, "A path has no / at its end. Nothing was sent."],
    [{ pattern: "//" }, "A path has no empty part. Nothing was sent."],
    [{ pattern: "//app" }, "A path has no empty part. Nothing was sent."],
    [{ pattern: "/a/../b" }, "A path has no part . or .. in it. Nothing was sent."],
    [{ pattern: "/app/", count: 1 }, "A page of nodes takes a count of 2 or more. Nothing was sent."],
    [{ pattern: "/app/", cursor: "7" }, mark],
    [{ pattern: "/app/", cursor: "after:" }, mark],
    [{ pattern: "/app/", cursor: "after:YR" }, mark],
    [{ pattern: "/app/", cursor: after("a/b") }, mark],
    [{ pattern: "/app/c", cursor: after("a") }, mark],
  ])("%j is refused", async (request, message) => {
    const open = await session({ nodes: tree() });
    expect(await refusalOf(open.scan(request))).toEqual({
      kind: "refused-before-send",
      outcome: "not-sent",
      message,
    });
    expect(open.asked()).toEqual([]);
  });
});
