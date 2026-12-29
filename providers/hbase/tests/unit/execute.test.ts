/** One run of the editor: the rows of each command, its pages, when a result is whole, and what is told beside it. */
import { describe, expect, test } from "bun:test";
import type { HBaseServer } from "../helpers/hbase-server";
import { refusalOf, callContext } from "../helpers/served";
import { session } from "../helpers/session";
import { until } from "../helpers/until";

const UNLIMITED = { unlimited: true } as const;

describe("a row of the grid", () => {
  test("is one cell, with its bytes as text or in the shell's quoted form", async () => {
    const open = await session();
    const { server, run } = open;
    server.seed("orders", "a", "d:text", "é");
    server.seed(
      "orders",
      Buffer.from([0, 0xff]),
      Buffer.from("d:\x01", "latin1"),
      Buffer.from([0, 42]),
      "9223372036854775806",
    );
    server.seed("orders", "b", "d:", "");
    const { rows, end, answer } = await run("scan 'orders'");
    expect(answer.results[0]?.columns.map(({ name }) => name)).toEqual([
      "row",
      "column",
      "timestamp",
      "value",
      "escaped",
    ]);
    expect(rows).toEqual([
      {
        row: '"\\x00\\xFF"',
        column: '"d:\\x01"',
        timestamp: "9223372036854775806",
        value: '"\\x00*"',
        escaped: "row, column, value",
      },
      { row: "a", column: "d:text", timestamp: expect.any(Number), value: "é", escaped: null },
      { row: "b", column: "d:", timestamp: expect.any(Number), value: "", escaped: null },
    ]);
    expect(end).toEqual({ rowCount: 3 });
  });

  test("that is typed back reads the same row", async () => {
    const { server, run } = await session();
    const keys = ["a'b", 'a"b', "a\\b", "a#{b}", "\0", "\xff\xfe", "'"].map((key) => Buffer.from(key, "latin1"));
    for (const key of keys) server.seed("orders", key, "d:q", key);
    for (const { row, escaped } of (await run("scan 'orders'")).rows) {
      const typed = String(escaped).startsWith("row") ? String(row) : `'${String(row).replaceAll(/['\\]/g, "\\$&")}'`;
      // oxlint-disable-next-line no-await-in-loop -- one read after another.
      expect((await run(`get 'orders', ${typed}`)).rows.map((each) => each.row)).toEqual([row]);
    }
  });
});

test("a large value of bytes is base64, and it is said once", async () => {
  const { server, run } = await session();
  for (const row of ["a", "b"]) server.seed("orders", row, "d:q", Buffer.alloc(70_000, 0xff));
  const { rows, notices } = await run("scan 'orders'");
  expect(rows.map(({ escaped }) => escaped)).toEqual(["value as base64", "value as base64"]);
  expect(Buffer.from(String(rows[0]?.value), "base64")).toEqual(Buffer.alloc(70_000, 0xff));
  expect(notices).toEqual(["A value of more than 64 KiB that is no text is shown as base64."]);
});

describe("the options of a read", () => {
  const seed = (server: HBaseServer) => {
    for (const row of ["a", "b", "c"])
      for (const time of ["100", "200"]) server.seed("orders", row, "d:q", `${row}${time}`, time);
    server.seed("orders", "b", "e:x", "e", "150");
  };
  test.each([
    ["scan 'orders'", ["a200", "b200", "e", "c200"]],
    ["scan 'orders', {LIMIT => 2}", ["a200", "b200", "e"]],
    ["scan 'orders', {STARTROW => 'b'}", ["b200", "e", "c200"]],
    ["scan 'orders', {STOPROW => 'b'}", ["a200"]],
    ["scan 'orders', {ROWPREFIXFILTER => 'b'}", ["b200", "e"]],
    ["scan 'orders', {COLUMN => 'e'}", ["e"]],
    ["scan 'orders', {COLUMNS => ['d:q', 'e:none'], LIMIT => 1}", ["a200"]],
    ["scan 'orders', {VERSIONS => 2, ROWPREFIXFILTER => 'a'}", ["a200", "a100"]],
    ["scan 'orders', {TIMERANGE => [100, 200]}", ["a100", "b100", "e", "c100"]],
    ["get 'orders', 'b'", ["b200", "e"]],
    ["get 'orders', 'b', 'e'", ["e"]],
    ["get 'orders', 'b', {TIMESTAMP => 100}", ["b100"]],
    ["get 'orders', 'none'", []],
  ] as const)("%s", async (text, values) => {
    const { run } = await session({ seed });
    const { rows, end } = await run(text);
    expect(rows.map(({ value }) => String(value))).toEqual([...values]);
    expect(end).toEqual({ rowCount: values.length });
  });
});

test("a table or a family that is not there is told, and no text of the user's with it", async () => {
  const { run } = await session();
  expect(await refusalOf(run("scan 'marked'"))).toMatchObject({
    kind: "query",
    message: "There is no table of this name.",
  });
  expect((await refusalOf(run("get 'orders', 'r', 'marked:q'"))).message).toBe(
    "This table has no such column family. describe lists them.",
  );
  expect(await refusalOf(run("scan marked"))).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
});

test("the lists", async () => {
  const { run, server } = await session();
  expect((await run("list")).rows).toEqual([
    { namespace: "default", table: "orders" },
    { namespace: "shop", table: "orders" },
    { namespace: "hbase", table: "meta" },
  ]);
  expect((await run("list_namespace")).rows).toEqual([
    { namespace: "default" },
    { namespace: "shop" },
    { namespace: "hbase" },
  ]);
  expect((await run("list_namespace_tables 'shop'")).rows).toEqual([{ table: "orders" }]);
  expect((await refusalOf(run("list_namespace_tables 'gone'"))).message).toBe("There is no namespace of this name.");
  server.take = ({ path }) =>
    path === "/default%3Aorders/schema"
      ? {
          body: {
            ColumnSchema: [
              { name: "d", A: "1" },
              { name: "e", B: true, __proto__x: "2" },
            ],
          },
        }
      : undefined;
  const { rows, answer } = await run("describe 'orders'");
  expect(answer.results[0]?.columns.map(({ name }) => name)).toEqual(["family", "A", "B", "__proto__x"]);
  expect(rows).toEqual([
    { family: "d", A: "1", B: null, __proto__x: null },
    { family: "e", A: null, B: "true", __proto__x: "2" },
  ]);
});

test("a list takes at most 64 MiB of answers", async () => {
  const { run, server } = await session();
  const body = `{"table":[]${" ".repeat(24 * 1_048_576)}}`;
  server.take = ({ path }) => (path.endsWith("/tables") ? { body } : undefined);
  expect((await refusalOf(run("list"))).message).toContain("larger than 64 MiB together");
});

test("a description of more settings than a result shows is refused", async () => {
  const { run, server } = await session();
  const ColumnSchema = Array.from({ length: 400 }, (_, at) => ({ name: `f${at}`, [`s${at}`]: "1" }));
  server.take = ({ path }) => (path === "/default%3Aorders/schema" ? { body: { ColumnSchema } } : undefined);
  expect(await refusalOf(run("describe 'orders'"))).toMatchObject({ kind: "byte-budget-refusal" });
});

describe("the pages of a result", () => {
  const seed = (server: HBaseServer) => {
    for (let at = 0; at < 25; at += 1) server.seed("orders", `r${10 + at}`, "d:q", String(at));
  };
  test("go on behind one another, and the count stands on none of them", async () => {
    const { run } = await session({ seed });
    const read: unknown[] = [];
    for (const offset of [0, 10, 20]) {
      // oxlint-disable-next-line no-await-in-loop -- one page after another.
      const { rows, end } = await run("scan 'orders'", { limit: 10, offset });
      read.push(...rows.map(({ value }) => Number(value)));
      expect(end).toEqual({});
    }
    expect(read).toEqual(Array.from({ length: 25 }, (_, at) => at));
    expect((await refusalOf(run("scan 'orders'", { limit: 10, offset: 3 }))).message).toContain(
      "no longer be continued",
    );
  });
  test("a page that is just full does not say that it is all, and one read to its end does", async () => {
    const { run } = await session({ seed });
    expect((await run("scan 'orders'", { limit: 25, offset: 0 })).end).toEqual({});
    expect((await run("scan 'orders'", { limit: 26, offset: 0 })).end).toEqual({ rowCount: 25 });
    expect((await run("scan 'orders'", UNLIMITED)).end).toEqual({ rowCount: 25 });
    expect((await run("scan 'orders', {LIMIT => 25}", UNLIMITED)).end).toEqual({ rowCount: 25 });
  });
  test("a page that failed on its way is asked for again from its first row, and one that was closed goes on", async () => {
    const { run, server, provider, handle } = await session({ seed });
    const read = async (offset: number) =>
      (await run("scan 'orders'", { limit: 10, offset })).rows.map(({ value }) => Number(value));
    /** Answers `parts` requests of a page with three rows each, and the one behind them with `then`. */
    const inParts = (parts: number, then: { status: number; body: string } | null) => {
      let scans = 0;
      server.take = ({ path, query }) => {
        if (!path.endsWith("/*")) return undefined;
        scans += 1;
        if (scans <= parts) query.set("limit", "3");
        return scans === parts + 1 ? then : undefined;
      };
      return () => scans;
    };
    const limit = { maxRows: 1_000, maxBytes: 1_048_576, measure: () => 1 };
    const secondPage = async () => {
      const asked = { statement: "scan 'orders'", page: { limit: 10, offset: 10 } };
      return (await provider.console?.execute?.(handle, asked, callContext()))?.results[0];
    };

    await read(0);
    inParts(2, { status: 500, body: "" });
    const failing = await secondPage();
    for (let part = 0; part < 2; part += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one part after another.
      expect((await failing?.next(limit))?.rows).toHaveLength(3);
    }
    expect((await refusalOf(failing?.next(limit))).kind).toBe("database");
    await failing?.close();
    server.take = () => undefined;
    expect(await read(10)).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);

    await read(0);
    const scans = inParts(1, null);
    const result = await secondPage();
    expect((await result?.next(limit))?.rows).toHaveLength(3);
    const next = refusalOf(result?.next(limit));
    await until(() => scans() === 2);
    await result?.close();
    await next;
    server.take = () => undefined;
    expect(await read(13)).toEqual([13, 14, 15, 16, 17, 18, 19, 20, 21, 22]);
  });
  test("each tells of the base64 in its own rows, also where they were read with the page before", async () => {
    const { run, server } = await session();
    for (const name of ["a", "b"]) server.seed("orders", "r", `d:${name}`, Buffer.alloc(70_000, 0xff));
    for (const offset of [0, 1]) {
      // oxlint-disable-next-line no-await-in-loop -- one page after another.
      expect((await run("scan 'orders'", { limit: 1, offset })).notices).toHaveLength(1);
    }
    expect(server.requests.filter(({ path }) => path.endsWith("/*"))).toHaveLength(1);
  });
  test("a list is told as whole only where its page holds all of it", async () => {
    const { run } = await session();
    expect((await run("list", { limit: 2, offset: 0 })).end).toEqual({});
    expect((await run("list", { limit: 2, offset: 2 })).rows).toHaveLength(1);
    expect((await run("list", { limit: 4, offset: 0 })).end).toEqual({ rowCount: 3 });
  });
  test("an answer cut short with an error behind it is a failure and no count", async () => {
    const { run, server } = await session({ seed });
    let scans = 0;
    server.take = (request) => {
      if (!request.path.endsWith("/*")) return undefined;
      scans += 1;
      if (scans === 1) request.query.set("limit", "3");
      return scans === 2 ? { status: 500, body: "" } : undefined;
    };
    expect(await refusalOf(run("scan 'orders'", UNLIMITED))).toMatchObject({ kind: "database" });
  });
});

test("rows are made a few MiB at a time, however many an answer holds", async () => {
  const { provider, handle, server } = await session();
  for (let at = 0; at < 20; at += 1) server.seed("orders", `r${10 + at}`, "d:q", Buffer.alloc(1_000_000, 0x61));
  const answer = await provider.console?.execute?.(
    handle,
    { statement: "scan 'orders'", page: UNLIMITED },
    callContext(),
  );
  const [result] = answer?.results ?? [];
  const batch = await result?.next({ maxRows: 1_000, maxBytes: 256 * 1_048_576, measure: () => 1 });
  expect(batch?.rows.length).toBeLessThan(5);
  await result?.close();
});

test("a read that is stopped is told at once, and its request ends", async () => {
  const open = await session();
  open.server.take = ({ path }) => (path.endsWith("/*") ? null : undefined);
  const stop = new AbortController();
  const run = refusalOf(open.run("scan 'orders'", undefined, undefined, { signal: stop.signal }));
  while (open.server.requests.at(-1)?.path !== "/default%3Aorders/*") {
    // oxlint-disable-next-line no-await-in-loop -- one look after another.
    await Bun.sleep(2);
  }
  stop.abort();
  expect(await run).toEqual({ kind: "cancelled", message: "The request was cancelled." });
});

test("a result that is closed ends the read that is out for its next rows", async () => {
  const { provider, handle, server } = await session({
    seed: (made) => {
      for (let at = 0; at < 600; at += 1) made.seed("orders", `r${1_000 + at}`, "d:q", "v");
    },
  });
  const asked = { statement: "scan 'orders'", page: UNLIMITED };
  const answer = await provider.console?.execute?.(handle, asked, callContext());
  const [result] = answer?.results ?? [];
  const limit = { maxRows: 1_000, maxBytes: 1_048_576, measure: () => 1 };
  await result?.next(limit);
  const ended = Promise.withResolvers<void>();
  server.take = (_request, response) => {
    response.on("close", () => ended.resolve());
    return null;
  };
  const next = refusalOf(result?.next(limit) ?? Promise.resolve());
  await until(() => server.requests.filter(({ path }) => path === "/default%3Aorders/*").length === 2);
  await result?.close();
  await ended.promise;
  expect((await next).kind).toBe("cancelled");
});
