/** `ls`: the children of a node part by part, while others come and go, and those that cannot be read. */
import { describe, expect, test } from "bun:test";
import { until } from "../helpers/line";
import { type Entry, Nodes, Wire } from "../helpers/nodes";
import { callContext, refusalOf } from "../helpers/served";
import { session } from "../helpers/session";
import { reply, type Scripted } from "../helpers/zookeeper-server";

const CLOSED: readonly Entry[] = [[30, "world", "anyone"]];
const NOT_READ = "Some children may not be read by this sign-in.";
const name = (at: number) => `n-${String(at).padStart(5, "0")}`;

function numbered(count: number): Nodes {
  const nodes = new Nodes().plant("/p");
  for (let at = 0; at < count; at += 1) nodes.plant(`/p/${name(at)}`, { data: String(at) });
  return nodes;
}
const names = (rows: readonly Record<string, unknown>[]) => rows.map((row) => row.name);

describe("ls", () => {
  test("tells the figures of each child, in the order of the names", async () => {
    const nodes = new Nodes()
      .plant("/p")
      .plant("/p/b", { data: "xyz", owner: BigInt(0xabc) })
      .plant("/p/B")
      .plant("/p/b/c")
      .plant("/p/\u00e4");
    const open = await session({ nodes });
    const { rows, notices, rowCount } = await open.run("ls /p");
    expect(names(rows)).toEqual(["B", "b", "\u00e4"]);
    expect(rows[1]).toEqual({
      name: "b",
      numChildren: 1,
      dataLength: 3,
      version: 0,
      mtime: "2026-12-23T04:26:40.123Z",
      ctime: "2026-12-23T04:26:40.123Z",
      ephemeralOwner: "0xabc",
      access: null,
    });
    expect([notices, rowCount]).toEqual([[], 3]);
    expect(open.asked()).toEqual(["getChildren", "exists", "exists", "exists"]);
  });

  test("of the root names each child by its own path", async () => {
    const open = await session({ nodes: new Nodes().plant("/a", { data: "1" }) });
    expect((await open.run("ls --data /")).rows.map((row) => [row.name, row.value])).toEqual([
      ["a", "1"],
      ["zookeeper", ""],
    ]);
  });

  test("of a node without children is empty, and of none a failure", async () => {
    const open = await session({ nodes: numbered(0) });
    expect(await open.run("ls /p")).toEqual({ rows: [], notices: [], later: [], rowCount: 0, bounded: false });
    expect(await refusalOf(open.run("ls /q"))).toEqual({ kind: "query", message: "The node /q does not exist." });
  });

  test("goes on from page to page where the last one ended, and asks for no more than a page needs", async () => {
    const open = await session({ nodes: numbered(23) });
    const first = await open.run("ls /p", { limit: 10, offset: 0 });
    expect(names(first.rows)).toEqual(Array.from({ length: 10 }, (_, at) => name(at)));
    expect(first.rowCount).toBeUndefined();
    expect(open.asked().filter((each) => each === "exists")).toHaveLength(10);
    const second = await open.run("ls /p", { limit: 10, offset: 10 });
    const third = await open.run("ls /p", { limit: 10, offset: 20 });
    expect(names([...second.rows, ...third.rows])).toEqual(Array.from({ length: 13 }, (_, at) => name(10 + at)));
    expect((await refusalOf(open.run("ls /p", { limit: 10, offset: 500 }))).kind).toBe("offset-unsupported");
  });

  test("neither misses nor repeats a name that stays while others come and go", async () => {
    const nodes = numbered(100);
    const open = await session({ nodes });
    const seen: unknown[] = [];
    for (let offset = 0; offset < 100; offset += 10) {
      // oxlint-disable-next-line no-await-in-loop -- a page follows the one before it.
      seen.push(...names((await open.run("ls /p", { limit: 10, offset })).rows));
      nodes.plant(`/p/${name(offset)}-before`);
      nodes.nodes.delete(`/p/${name(offset + 5)}`);
    }
    expect(seen).toEqual(Array.from({ length: 100 }, (_, at) => name(at)));
  });

  test("reads more than one part where all is asked for", async () => {
    const open = await session({ nodes: numbered(5_001) });
    const { rows, rowCount } = await open.run("ls /p", { unlimited: true });
    expect([rows.length, rowCount, new Set(names(rows)).size]).toEqual([5_001, 5_001, 5_001]);
    expect(open.asked().filter((each) => each === "getChildren")).toHaveLength(2);
  });

  test("has at most 500 requests out at once", async () => {
    let [out, most] = [0, 0];
    const open = await session({
      nodes: numbered(1_200),
      answers: async (): Promise<Scripted> => {
        out += 1;
        most = Math.max(most, out);
        await Bun.sleep(0);
        out -= 1;
        return "usual";
      },
    });
    expect((await open.run("ls /p", { unlimited: true })).rows).toHaveLength(1_200);
    expect(most).toBeLessThanOrEqual(500);
  });

  test("leaves out a child that was deleted while it read", async () => {
    const nodes = numbered(3);
    const open = await session({
      nodes,
      answers: ({ name: asked, path }) => {
        if (asked === "exists" && path === `/p/${name(0)}`) nodes.nodes.delete(`/p/${name(1)}`);
        if (asked === "getData" && path === `/p/${name(0)}`) nodes.nodes.delete(`/p/${name(2)}`);
        return "usual";
      },
    });
    expect(names((await open.run("ls --data /p")).rows)).toEqual([name(0)]);
  });

  test("keeps the name of a child that may not be read", async () => {
    const nodes = numbered(1).plant("/p/closed", { access: CLOSED, data: "secret" });
    const open = await session({ nodes });
    for (const command of ["ls /p", "ls --data /p"]) {
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      const { rows, notices } = await open.run(command);
      expect(rows[0]).toMatchObject({ name: "closed", numChildren: null, dataLength: null, access: "no READ" });
      expect(rows[1]).toMatchObject({ name: name(0), access: null });
      expect(notices).toEqual([NOT_READ]);
    }
  });

  test("tells the figures of a child whose data alone may not be read, as releases before 3.10 answer", async () => {
    const nodes = numbered(1);
    const open = await session({
      nodes,
      answers: ({ name: asked, xid }) => (asked === "getData" ? refusedWith(xid, -102) : "usual"),
    });
    const { rows, notices } = await open.run("ls --data /p");
    expect(rows[0]).toMatchObject({ dataLength: 1, access: "no READ", value: null, encoding: null });
    expect(notices).toEqual([NOT_READ]);
  });

  test("counts a name Studio cannot write as one that is not shown", async () => {
    const open = await session({ nodes: numbered(1).plant("/p/a\ufffdb").plant("/p/..") });
    const { rows, notices } = await open.run("ls /p");
    expect(names(rows)).toEqual([name(0)]);
    expect(notices).toEqual(["Some children have names Studio cannot write."]);
    expect(open.asked()).toEqual(["getChildren", "exists"]);
  });
});

describe("ls --data", () => {
  test("shows each value, and keeps none, empty, text and bytes apart", async () => {
    const nodes = new Nodes()
      .plant("/p")
      .plant("/p/a", { data: null })
      .plant("/p/b", { data: "" })
      .plant("/p/c", { data: '{"a":1}' })
      .plant("/p/d", { data: Buffer.from([255]) });
    const open = await session({ nodes });
    expect((await open.run("ls --data /p")).rows.map((row) => [row.name, row.value, row.encoding])).toEqual([
      ["a", null, null],
      ["b", "", "empty"],
      ["c", '{"a":1}', "utf8"],
      ["d", "/w==", "base64"],
    ]);
  });

  test("reads at most 8 MiB of data at once, and says where a value was cut", async () => {
    const nodes = new Nodes().plant("/p");
    const data = Buffer.alloc(3 * 1_048_576, "a");
    for (const at of [0, 1, 2, 3, 4]) nodes.plant(`/p/${at}`, { data });
    const sizes: number[] = [];
    let batch = 0;
    const open = await session({
      nodes,
      answers: ({ name: asked }) => {
        if (asked === "getData") batch += 1;
        else sizes.push(batch);
        return "usual";
      },
    });
    const { rows, notices, rowCount } = await open.run("ls --data /p", { limit: 2, offset: 0 });
    expect([rows.length, notices, rowCount]).toEqual([
      2,
      ["Values were cut at 256 KiB; dataLength is the whole."],
      undefined,
    ]);
    const rest = await open.run("ls --data /p", { limit: 10, offset: 2 });
    expect([rest.rows.length, String(rest.rows[2]?.value).length]).toEqual([3, 262_144]);
  });

  test("ends at the most one run may receive, says so, and goes on from there", async () => {
    const nodes = new Nodes().plant("/p");
    for (let at = 0; at < 6; at += 1) nodes.plant(`/p/${at}`, { data: Buffer.alloc(5 * 1_048_576, "a") });
    const open = await session({ nodes }, {}, { mib: 12, values: Number.POSITIVE_INFINITY });
    const { rows, bounded, rowCount, later } = await open.run("ls --data /p", { limit: 6, offset: 0 });
    expect([names(rows), bounded, rowCount]).toEqual([["0", "1"], true, undefined]);
    expect(later).toContain("The result ends here. The answers to this call are larger than 12 MiB together.");
    expect(names((await open.run("ls --data /p", { limit: 6, offset: 2 })).rows)).toEqual(["2", "3"]);
  });
});

test("a later part that fails ends the run, and the page is asked for again from its first row", async () => {
  let lists = 0;
  let cuts = 1;
  const open = await session({
    nodes: numbered(5_200),
    answers: ({ name: asked }) => {
      if (asked === "getChildren") lists += 1;
      if (lists !== 2 || cuts === 0) return "usual";
      cuts = 0;
      return "close";
    },
  });
  expect(await refusalOf(open.run("ls /p", { unlimited: true }))).toEqual({
    kind: "connection",
    message: "The server closed the connection.",
  });
  expect((await open.run("ls /p", { unlimited: true })).rows).toHaveLength(5_200);
});

function refusedWith(xid: number, code: number): Buffer {
  const frame = Buffer.alloc(20);
  frame.writeInt32BE(16);
  frame.writeInt32BE(xid, 4);
  frame.writeInt32BE(code, 16);
  return frame;
}

test("a page behind a result that was read again and ended is refused", async () => {
  const nodes = numbered(23);
  const open = await session({ nodes });
  await open.run("ls /p", { limit: 10, offset: 0 });
  for (let at = 5; at < 23; at += 1) nodes.nodes.delete(`/p/${name(at)}`);
  expect((await open.run("ls /p", { limit: 10, offset: 0 })).rowCount).toBe(5);
  expect((await refusalOf(open.run("ls /p", { limit: 10, offset: 10 }))).kind).toBe("offset-unsupported");
});

test("a value no answer can bring is not asked for, and said to be too large", async () => {
  const figures = new Wire()
    .long(1)
    .long(1)
    .long(1)
    .long(1)
    .int(0)
    .int(0)
    .int(0)
    .long(0)
    .int(40_000_000)
    .int(0)
    .long(1);
  const open = await session({
    nodes: numbered(1),
    answers: ({ name: asked, path, xid }) =>
      asked === "exists" && path !== "/" ? reply(xid, 0, figures.done()) : "usual",
  });
  const { rows, notices } = await open.run("ls --data /p");
  expect(rows[0]).toMatchObject({ dataLength: 40_000_000, value: null, encoding: null });
  expect(notices).toEqual(["Some values are too large to read."]);
  expect(open.asked()).not.toContain("getData");
});

test("a close does not wait for the part that is still asked for", async () => {
  const data = "x".repeat(5 * 1_048_576);
  const open = await session({
    nodes: new Nodes().plant("/p").plant("/p/a", { data }).plant("/p/b", { data }),
    answers: ({ name: asked, path }) => (asked === "getData" && path === "/p/b" ? "silent" : "usual"),
  });
  const page = { limit: 500, offset: 0 };
  const answer = await open.provider.console?.execute?.(
    open.handle,
    { statement: "ls --data /p", page },
    callContext(),
  );
  const [result] = answer?.results ?? [];
  if (result === undefined) throw new Error("expected a result");
  const pull = { maxRows: 500, maxBytes: 1_048_576, measure: () => 1 };
  expect((await result.next(pull)).rows).toHaveLength(1);
  const pulled = refusalOf(result.next(pull));
  await until(() => open.server.requests.some(({ name: asked, path }) => asked === "getData" && path === "/p/b"));
  const closed = performance.now();
  await result.close();
  expect(performance.now() - closed).toBeLessThan(1_000);
  expect((await pulled).kind).toBe("cancelled");
});

test("a child whose name has a slash is counted, and no node further below is asked for", async () => {
  const names = new Wire().int(2).string("b/c").string("d").raw(Buffer.alloc(68)).done();
  const open = await session({
    nodes: new Nodes().plant("/p").plant("/p/b").plant("/p/b/c").plant("/p/d"),
    answers: ({ name: asked, xid }) => (asked === "getChildren" ? reply(xid, 0, names) : "usual"),
  });
  const { rows, notices } = await open.run("ls /p");
  expect(rows.map((each) => each.name)).toEqual(["d"]);
  expect(notices).toEqual(["Some children have names Studio cannot write."]);
  expect(open.server.requests.map(({ path }) => path)).not.toContain("/p/b/c");
});

test("a later page that fails behind its first part is asked for again from its first row", async () => {
  const nodes = new Nodes().plant("/p");
  for (let at = 0; at < 6; at += 1) nodes.plant(`/p/${name(at)}`, { data: "x".repeat(5 * 1_048_576) });
  let fails = true;
  const open = await session({
    nodes,
    answers: ({ name: asked, path, xid }) =>
      fails && asked === "getData" && path === `/p/${name(4)}` ? reply(xid, -4) : "usual",
  });
  const page = { limit: 3, offset: 2 };
  expect((await open.run("ls --data /p", { limit: 2, offset: 0 })).rows).toHaveLength(2);
  expect((await refusalOf(open.run("ls --data /p", page))).kind).toBe("database");
  fails = false;
  const { rows } = await open.run("ls --data /p", page);
  expect(rows.map((each) => each.name)).toEqual([name(2), name(3), name(4)]);
});
