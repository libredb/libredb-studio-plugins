import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Cell } from "../../src/answers";
import type { Client, Send } from "../../src/client";
import type { Range } from "../../src/command";
import { type CellPart, type CellReading, readCells } from "../../src/scan";
import { clientOf, failure, senderOf } from "../helpers/direct";
import { type HBaseServer, inOrder, MARKED } from "../helpers/hbase-server";
import { expectedOf, hostileCells, numbers, readingOf, seedModel, textOfCell } from "../helpers/model";
import { startServer } from "../helpers/session";

let server: HBaseServer;
let client: Client;
let send: Send;
beforeEach(async () => {
  server = await startServer();
  client = clientOf(server.port);
  send = senderOf(client);
});
afterEach(() => client.close());

const ALL: Range = {
  start: Buffer.alloc(0),
  stop: undefined,
  columns: [],
  versions: 1,
  time: undefined,
  most: undefined,
};

async function readAll(table: string, range: Range, count = 500): Promise<readonly Cell[]> {
  const cells: Cell[] = [];
  let next: CellReading | undefined = readCells(table, range);
  while (next !== undefined) {
    // As a page asks: for what is left of it.
    // oxlint-disable-next-line no-await-in-loop -- each request goes on behind the one before it.
    const part: CellPart = await next(send, count - (cells.length % count));
    cells.push(...part.cells);
    next = part.next;
  }
  return cells;
}
const query = (at: number) => server.requests[at]?.query;

test.each(Array.from({ length: 24 }, (_, at) => at + 1))(
  "readings of hostile keys answer what a plain read of the table holds, %d",
  async (seed) => {
    const random = numbers(seed);
    const cells = hostileCells(random);
    expect(cells.length).toBeGreaterThan(900);
    seedModel(server, cells);
    for (let count = 0; count < 10; count += 1) {
      const range = readingOf(random, cells);
      // oxlint-disable-next-line no-await-in-loop -- the readings share one connection.
      const read = await readAll("model", range, random.one([5, 40, 500]));
      expect(read.map(textOfCell)).toEqual(expectedOf(range, cells).map(textOfCell));
    }
  },
  // The longest one works for over a second here, and for more than Bun's five on a slower machine.
  30_000,
);

describe("one request", () => {
  test("is bounded, and carries what is asked for alone", async () => {
    await readAll("orders", ALL, 2_000);
    expect(server.asked()).toEqual(["GET /default%3Aorders/*?limit=500&batchsize=20"]);
    await readAll("orders", {
      ...ALL,
      start: Buffer.from("a b"),
      stop: Buffer.from("é"),
      columns: [
        { family: Buffer.from("d"), qualifier: undefined },
        { family: Buffer.from("d"), qualifier: Buffer.from("x") },
      ],
      versions: 100,
      time: ["1", "2"],
      most: 3,
    });
    expect(Object.fromEntries(query(1) ?? [])).toEqual({
      limit: "4",
      batchsize: "101",
      maxversions: "100",
      starttime: "1",
      endtime: "2",
      column: "d",
      startrow: "a b",
      endrow: "é",
    });
  });
  test("is not made where no row can be meant", async () => {
    const range = { ...ALL, start: Buffer.from("b"), stop: Buffer.from("b") };
    expect(await readAll("orders", range)).toEqual([]);
    expect(server.requests).toEqual([]);
  });
});

describe("the end", () => {
  test("is no answer that is shorter than asked for", async () => {
    for (const row of ["a", "b", "c", "d"]) server.seed("orders", row, "d:q", row);
    // Each answer holds one batch, however many are asked for.
    server.take = (request) => {
      request.query.set("limit", "1");
      return undefined;
    };
    expect((await readAll("orders", ALL)).map(({ row }) => row.toString())).toEqual(["a", "b", "c", "d"]);
    expect(server.requests).toHaveLength(5);
  });
  test("is not told where the request behind the last cells fails", async () => {
    for (const row of ["a", "b"]) server.seed("orders", row, "d:q", row);
    const first = await readCells("orders", ALL)(send, 500);
    expect(first.cells).toHaveLength(2);
    (server.tables.get("orders") as { disabled?: boolean }).disabled = true;
    const error = await failure(first.next?.(send, 500) ?? Promise.resolve());
    expect(error.message).toContain("It may be disabled");
    expect(error.message).not.toContain(MARKED);
  });
  test("is there once the row behind the last one wanted was seen, also behind a wide row", async () => {
    for (let at = 0; at < 250; at += 1) server.seed("orders", "a", `d:${at}`, "v");
    for (const row of ["b", "c"]) server.seed("orders", row, "d:q", row);
    for (const [most, cells, requests] of [
      [1, 250, 2],
      [2, 251, 2],
    ] as const) {
      const before = server.requests.length;
      // oxlint-disable-next-line no-await-in-loop -- the requests of each reading are counted.
      expect(await readAll("orders", { ...ALL, most })).toHaveLength(cells);
      expect(server.requests.length - before).toBe(requests);
    }
  });
});

test("a cell written between two requests makes no other cell come twice", async () => {
  for (const row of ["a", "b", "c"]) server.seed("orders", row, "d:q", "1", "100");
  const first = await readCells("orders", { ...ALL, versions: 3 })(send, 2);
  server.seed("orders", "b", "d:q", "2", "200");
  server.seed("orders", "a", "d:z", "2", "200");
  const second = await first.next?.(send, 500);
  expect(second?.cells.map(textOfCell)).toEqual(["62/64/71@200", "63/64/71@100"]);
});

describe("cells that are too large together", () => {
  test("are asked for again, fewer at once, down to one", async () => {
    for (let at = 0; at < 4; at += 1) server.seed("orders", `r${at}`, "d:q", "v");
    const large = "x".repeat(33 * 1_048_576);
    server.take = ({ query: asked }) =>
      Number(asked.get("limit")) > 1 || Number(asked.get("batchsize")) > 1 ? { body: large } : undefined;
    const part = await readCells("orders", ALL)(send, 500);
    expect(part.cells).toHaveLength(1);
    const asked = server.requests.map(({ query: each }) => [each.get("limit"), each.get("batchsize")].join("/"));
    expect(asked).toEqual(["500/20", "62/20", "7/20", "1/20", "1/2", "1/1"]);
    await part.next?.(send, 500);
    expect(server.requests.at(-1)?.query.get("limit")).toBe("1");
  });
  test("are refused where one is", async () => {
    server.take = () => ({ body: `[${"0,".repeat(1_000_000)}0]` });
    const error = await failure(readCells("orders", { ...ALL, versions: 2 })(send, 1));
    expect(error).toMatchObject({ kind: "byte-budget-refusal" });
    expect(error.message).toContain("Name fewer columns or fewer VERSIONS");
    expect(server.requests.map(({ query: each }) => each.get("batchsize"))).toEqual(["20", "3"]);
  });
});

test("a place whose names are too long for one address ends the reading with a reason", async () => {
  const row = "r".repeat(6_000);
  server.seed("orders", row, "d:q", "v");
  const first = await readCells("orders", ALL)(send, 500);
  expect(first.cells).toHaveLength(1);
  expect((await failure(first.next?.(send, 500) ?? Promise.resolve())).message).toContain("too long for one address");
  expect(server.requests).toHaveLength(1);
});

test("a start that is no text is where the reading begins, however long the text before it", async () => {
  for (const length of [1, 95, 700]) {
    const head = Buffer.alloc(length, 0x61);
    const start = Buffer.concat([head, Buffer.from([0x80])]);
    const behind = Buffer.concat([start, Buffer.alloc(1)]);
    for (const row of [head, Buffer.concat([head, Buffer.from("b")]), start, behind]) {
      server.seed("orders", row, "d:q", "v");
    }
    // oxlint-disable-next-line no-await-in-loop -- one length after another.
    expect((await readAll("orders", { ...ALL, start })).map(({ row }) => row)).toEqual([start, behind]);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect((await readAll("orders", { ...ALL, start, stop: behind })).map(({ row }) => row)).toEqual([start]);
    (server.tables.get("orders") as { cells: unknown[] }).cells = [];
  }
});

test("a start that is no text makes no address a gateway of 8 KiB refuses", async () => {
  for (const start of [[0x80], [0x80, 0], [0x80, 0x80], [0xc3, 0], [0xff, 0xff]]) {
    const row = Buffer.concat([Buffer.from(start), Buffer.alloc(14, 0xfe)]);
    server.seed("orders", row, "d:q", "v");
    const range = { ...ALL, start: row, most: 1 };
    // oxlint-disable-next-line no-await-in-loop -- one start after another.
    expect((await readAll("orders", range)).map((cell) => cell.row)).toEqual([row]);
  }
  expect(Math.max(...server.asked().map((target) => target.length))).toBeLessThan(7_100);
});

test("one row that is no text is sought by its own prefix alone", async () => {
  const start = Buffer.from([0x61, 0x80, 1]);
  await readAll("orders", { ...ALL, start, stop: Buffer.concat([start, Buffer.alloc(1)]) }, 500);
  const filter = Buffer.from(server.requests.at(0)?.query.get("filter_b64") ?? "", "base64url").toString("latin1");
  expect(filter.split("PrefixFilter(")).toHaveLength(2);
});

test("a start of 4,700 bytes, which no filter that seeks fits beside, is where the reading begins", async () => {
  const text = Buffer.alloc(4_700, "a");
  const start = Buffer.concat([text, Buffer.from([0xff])]);
  for (const row of [text, start, Buffer.from("b")]) server.seed("orders", row, "d:q", "v");
  const { cells } = await readCells("orders", { ...ALL, start })(send, 500);
  expect(cells.map(({ row }) => row)).toEqual([start, Buffer.from("b")]);
});

test.each(["d", "columns"])(
  "rows of few bytes behind one another are read from each on, in the family %s",
  async (name) => {
    const keys = [[0x80], [0x80, 0], [0x80, 0, 1], [0x80, 6], [0x80, 0x80], [0x81], [0x81, 0]].map((key) =>
      Buffer.from(key),
    );
    server.tables.set("short", { families: [name], cells: [] });
    for (const row of keys) server.seed("short", row, `${name}:q`, "v");
    for (const [at, start] of keys.entries()) {
      const stop = Buffer.concat([start, Buffer.alloc(1)]);
      // oxlint-disable-next-line no-await-in-loop -- one reading after another.
      expect((await readAll("short", { ...ALL, start }, 1)).map(({ row }) => row)).toEqual(keys.slice(at));
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await readAll("short", { ...ALL, start, stop })).map(({ row }) => row)).toEqual([start]);
    }
  },
);

test("one row is read to its end with a key of 2,500 bytes, text or none", async () => {
  const keys = [
    Buffer.alloc(2_500, "a"),
    Buffer.from("\u{1F600}".repeat(625)),
    Buffer.concat([Buffer.from("\u{1F600}".repeat(624)), Buffer.alloc(4, 0xff)]),
    Buffer.alloc(2_500, 0),
    Buffer.alloc(2_500, 0xff),
  ];
  for (const start of keys) {
    const stop = Buffer.concat([start, Buffer.alloc(1)]);
    for (const row of [start.subarray(0, -1), start, stop]) {
      for (const column of ["d:a", "d:b", "e:"]) server.seed("orders", row, column, "v");
    }
    for (const versions of [1, 2]) {
      const range = { ...ALL, start, stop, versions };
      // oxlint-disable-next-line no-await-in-loop -- one reading after another.
      const read = await readAll("orders", range, 1);
      expect(read.map(textOfCell)).toEqual(expectedOf(range, server.tables.get("orders")?.cells ?? []).map(textOfCell));
      expect(read).toHaveLength(3);
    }
  }
});

test("one row whose answer ends among the versions of a column goes on with the others", async () => {
  for (const start of [Buffer.from("a"), Buffer.from([0x80])]) {
    for (let at = 0; at < 21; at += 1) {
      server.seed("orders", start, `d:${Math.floor(at / 3)}`, "v", String(100 + (at % 3)));
    }
    const range = { ...ALL, start, stop: Buffer.concat([start, Buffer.alloc(1)]), versions: 3 };
    // oxlint-disable-next-line no-await-in-loop -- one row after the other.
    expect(await readAll("orders", range, 1)).toHaveLength(21);
  }
});

test("one row with columns too long for its address is told what to shorten, and nothing of STARTROW", async () => {
  const start = Buffer.alloc(2_500, 0xff);
  const columns = [{ family: Buffer.from("d"), qualifier: Buffer.alloc(8_000, 0xff) }];
  const one = readCells("orders", { ...ALL, start, stop: Buffer.concat([start, Buffer.alloc(1)]), columns });
  const { message } = await failure(one(send, 500));
  expect(message).toContain("Name fewer columns, or shorter ones.");
  expect(message).not.toContain("STARTROW");
});

test("a row of 3,000 characters, and a long one that is no text, are read on from", async () => {
  const rows = [Buffer.alloc(3_000, 0x61), Buffer.concat([Buffer.alloc(1_500, 0x62), Buffer.from([0x80, 1])])];
  for (const row of rows) for (const column of ["d:a", "d:b"]) server.seed("orders", row, column, "v");
  expect(await readAll("orders", ALL, 1)).toHaveLength(4);
});

test("an answer that is not what was asked for is none of HBase, and is not read for ever", async () => {
  const cell = (row: string, column = "d:q", timestamp = 1) => ({
    key: Buffer.from(row).toString("base64"),
    Cell: [{ column: Buffer.from(column).toString("base64"), timestamp, $: "" }],
  });
  for (const row of ["a", "b"]) server.seed("orders", row, "d:q", "v");
  const answers: readonly object[][] = [[cell("b"), cell("a")], [cell("a"), cell("a")], Array(501).fill(cell("a"))];
  for (const Row of answers) {
    server.take = () => ({ body: { Row } });
    // oxlint-disable-next-line no-await-in-loop -- one answer after another.
    expect((await failure(readCells("orders", ALL)(send, 500))).message).toContain("not one of HBase");
  }
  server.take = undefined;
  const first = await readCells("orders", ALL)(send, 500);
  server.take = () => ({ body: { Row: [cell("a")] } });
  expect((await failure(first.next?.(send, 500) ?? Promise.resolve())).message).toContain("not one of HBase");
});

test.each([1, 20, 100])("one request asks for at most 10,000 cells, with VERSIONS %i too", async (versions) => {
  server.seed("orders", "a", "d:q", "v");
  await readAll("orders", { ...ALL, versions }, 5_000);
  const { query } = server.requests.at(0) as { query: URLSearchParams };
  const [limit, batch] = ["limit", "batchsize"].map((name) => Number(query.get(name))) as [number, number];
  expect(limit * batch).toBeGreaterThan(9_000);
  expect(limit * batch).toBeLessThanOrEqual(10_000);
  expect(batch).toBeGreaterThan(versions === 1 ? 1 : versions);
});

test("a cell of a row outside of the range asked for is none of HBase", async () => {
  const cell = (row: string) => ({
    key: Buffer.from(row).toString("base64"),
    Cell: [{ column: Buffer.from("d:q").toString("base64"), timestamp: 1, $: "" }],
  });
  const range = { ...ALL, start: Buffer.from("b"), stop: Buffer.from("d") };
  const answered = (...rows: string[]) => {
    server.take = () => ({ body: { Row: rows.map(cell) } });
    return readCells("orders", range)(send, 500);
  };
  expect((await answered("b", "c")).cells).toHaveLength(2);
  for (const rows of [["a"], ["a", "b"], ["d"], ["c", "d"]]) {
    // oxlint-disable-next-line no-await-in-loop -- one answer after another.
    expect((await failure(answered(...rows))).message).toContain("not one of HBase");
  }
});

test("cells keep the order of HBase", () => {
  const cells = hostileCells(numbers(3));
  expect([...cells].sort(inOrder)).toEqual([...cells]);
});
