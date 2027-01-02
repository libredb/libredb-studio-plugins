/** The rows of an answer as Studio pulls them: pages, columns, notices, and every way an answer may end. */
import { describe, expect, test } from "bun:test";
import { PAGE_MAX_BYTES, pumpPage, readerSource } from "@libredb/provider-sdk/calls";
import { brokeOff, DgraphError } from "../../src/errors";
import { readText } from "../../src/reading";
import { AnswerRows } from "../../src/rows";

interface Served {
  readonly text: string;
  readonly offset?: number;
  readonly limit?: number;
  readonly query?: string;
  /** How many bytes come at once. */
  readonly size?: number;
  /** What the body throws behind the text, in place of its end. */
  readonly ends?: unknown;
}

const CALL = { signal: new AbortController().signal, deadline: Date.now() + 600_000 };
const Q = "{ q(func: has(name)) { uid name } }";

function rowsOf({ text, offset = 0, limit = Number.POSITIVE_INFINITY, query = Q, size = 65_536, ends }: Served) {
  const bytes = Buffer.from(text);
  let at = 0;
  const body = {
    reads: 0,
    closed: 0,
    async read(): Promise<Buffer | null> {
      body.reads += 1;
      if (at >= bytes.length) {
        if (ends !== undefined) throw ends;
        return null;
      }
      at += size;
      return bytes.subarray(at - size, at);
    },
    close() {
      body.closed += 1;
    },
  };
  const failed = (said: string) => new DgraphError("query", `Dgraph says ${said}`);
  const filtered = (said: string) => said;
  return { rows: new AnswerRows(body, { offset, limit, reading: readText(query), failed, filtered }), body };
}

/** Everything a page gives, and how it ends. */
async function readAll(served: Served) {
  const { rows, body } = rowsOf(served);
  const given: (readonly unknown[])[] = [];
  const names: string[] = [];
  let failure: unknown;
  try {
    await rows.begin();
    names.push(...rows.columns.map(({ name }) => name));
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- a batch is asked for once the one before came.
      const batch = await rows.next();
      names.push(...(batch.newColumns ?? []).map(({ name }) => name));
      given.push(...batch.rows);
      done = batch.done;
    }
  } catch (error) {
    failure = error;
  }
  const { rowCount, notices } = rows;
  return { names, given, failure, rowCount, notices, closed: body.closed };
}

const answer = (blocks: object, extensions: object = {}) => JSON.stringify({ data: blocks, extensions });
const nodes = (count: number, more: (at: number) => Record<string, unknown> = () => ({})) =>
  Array.from({ length: count }, (_, at): Record<string, unknown> => ({
    uid: `0x${(at + 1).toString(16)}`,
    ...more(at),
  }));

describe("the columns", () => {
  test("the id stands first and the others as they are first seen, and a member a row lacks is none", async () => {
    const { names, given, rowCount } = await readAll({
      text: answer({
        q: [
          { name: "Ada", uid: "0x1" },
          { age: 7, uid: "0x2", name: null },
        ],
      }),
    });
    expect(names).toEqual(["uid", "name", "age"]);
    expect(given).toEqual([
      ["0x1", "Ada", undefined],
      ["0x2", null, 7],
    ]);
    expect(rowCount).toBe(2);
  });

  test("the blocks of one text stand in one result, each row with the name of its own", async () => {
    const query = "{ a(func: has(name)) { name } b(func: has(x)) { x } }";
    const { names, given } = await readAll({
      query,
      text: answer({ a: [{ name: "Ada" }], b: [], c: [{ uid: "0x1" }] }),
    });
    expect(names).toEqual(["block", "uid", "name"]);
    expect(given).toEqual([
      ["a", undefined, "Ada"],
      ["c", "0x1", undefined],
    ]);
  });

  test("a predicate called block keeps its value beside the block's name, also where a later row brings it", async () => {
    const query = "{ a(func: has(name)) { block } b(func: has(x)) { x } }";
    const first = await readAll({ query, text: answer({ a: [{ block: 3, "block (2)": 4 }] }) });
    expect(first.names).toEqual(["block", "block (3)", "block (2)"]);
    expect(first.given).toEqual([["a", 3, 4]]);
    const rows = [...nodes(600), { uid: "0x0", block: 9 }];
    const later = await readAll({ query, text: answer({ a: rows }), size: 64 });
    expect(later.names).toEqual(["block", "uid", "block (2)"]);
    expect(later.given.at(-1)).toEqual(["a", "0x0", 9]);
  });

  test("the fields of expand stand in the order of their names, whatever order they came in", async () => {
    const query = "{ q(func: has(name)) { uid expand(_all_) } }";
    for (const q of [[{ uid: "0x1", b: 1, a: 2, c: 3 }], [{ c: 3, a: 2, uid: "0x1", b: 1 }]]) {
      // oxlint-disable-next-line no-await-in-loop -- one answer after another is enough here.
      expect((await readAll({ query, text: answer({ q }) })).names).toEqual(["uid", "a", "b", "c"]);
    }
  });

  test("a field a later batch brings is a column behind the others", async () => {
    const q = nodes(2_000, (at) => (at === 1_500 ? { late: true } : { name: "n" }));
    const { names, given } = await readAll({ text: answer({ q }), size: 512 });
    expect(names).toEqual(["uid", "name", "late"]);
    expect(given[1_500]).toEqual(["0x5dd", undefined, true]);
    expect(given[0]).toEqual(["0x1", "n"]);
    expect(given.at(-1)).toEqual(["0x7d0", "n", undefined]);
  });

  test("more than a thousand columns are refused with a way on", async () => {
    const wide = (count: number) =>
      answer({ q: [Object.fromEntries(Array.from({ length: count }, (_, at) => [`p${at}`, at]))] });
    expect((await readAll({ text: wide(1_000) })).names).toHaveLength(1_000);
    const { failure } = await readAll({ text: wide(1_001) });
    expect((failure as Error).message).toBe(
      "This answer has more than 1,000 different fields, the most this provider shows. Name the predicates to read in place of expand(_all_).",
    );
  });

  test("a node that shows nothing is a row all the same", async () => {
    expect(await readAll({ text: answer({ q: [{}, {}] }) })).toMatchObject({ names: [], given: [[], []], rowCount: 2 });
    const query = "{ a(func: has(name)) { name } b(func: has(x)) { x } }";
    expect(await readAll({ query, text: answer({ b: [{}] }) })).toMatchObject({ names: ["block"], given: [["b"]] });
  });

  test("an answer without a row has no column", async () => {
    expect(await readAll({ text: answer({ q: [] }) })).toMatchObject({ names: [], given: [], rowCount: 0 });
    expect(await readAll({ text: '{"data":{}}' })).toMatchObject({ names: [], given: [], failure: undefined });
  });
});

describe("a page", () => {
  const q = nodes(25, (at) => ({ n: at }));

  test.each([1, 2, 3, 7, 500])("pages of %i rows give each row once", async (limit) => {
    const seen: unknown[] = [];
    for (let offset = 0; offset < 25; offset += limit) {
      // oxlint-disable-next-line no-await-in-loop -- pages are asked for one after another.
      const { given } = await readAll({ text: answer({ q }), offset, limit, size: 40 });
      expect(given.length).toBe(Math.min(limit, 25 - offset));
      seen.push(...given.map(([, n]) => n));
    }
    expect(seen).toEqual(q.map(({ n }) => n));
  });

  test("the connection is closed behind its last row, and no further part is read", async () => {
    const { rows, body } = rowsOf({ text: answer({ q }), limit: 3, size: 20 });
    await rows.begin();
    expect((await rows.next()).done).toBe(true);
    expect(body.closed).toBeGreaterThan(0);
    expect(body.reads).toBeLessThan(8);
    expect(rows.rowCount).toBeUndefined();
  });

  test("a page behind the last row is empty and not an error", async () => {
    expect(await readAll({ text: answer({ q }), offset: 25, limit: 10 })).toMatchObject({
      given: [],
      failure: undefined,
    });
  });

  test.each([1, 2, 3, 7, 500])(
    "the SDK's pump takes pages of %i rows, also where a page is a byte too small",
    async (rowLimit) => {
      for (const maxBytes of [PAGE_MAX_BYTES, 64]) {
        const seen: unknown[] = [];
        for (let offset = 0, more = true; more;) {
          const { rows } = rowsOf({ text: answer({ q }), offset, limit: rowLimit + 1, size: 30 });
          // oxlint-disable-next-line no-await-in-loop -- pages are asked for one after another.
          await rows.begin();
          const source = readerSource(
            rows.columns,
            { read: () => rows.next(), close: async () => rows.close() },
            { sparseRows: true },
          );
          // oxlint-disable-next-line no-await-in-loop -- as above.
          const page = await pumpPage(source, { maxRows: rowLimit, maxBytes, batchMaxBytes: 1_048_576 }, CALL);
          // Each page brings a row, so more pages than rows are pages that never end.
          expect(page.rows.length).toBeGreaterThan(0);
          expect(offset).toBeLessThan(q.length);
          seen.push(...page.rows.map((row) => row[1]));
          offset += page.rows.length;
          more = page.end !== "done";
        }
        expect(seen).toEqual(q.map(({ n }) => n));
      }
    },
  );
});

describe("the end of an answer", () => {
  test("a failure in place of the data is Dgraph's words", async () => {
    const { failure } = await readAll({ text: '{"errors":[{"message":"no"}],"data":null}' });
    expect((failure as Error).message).toBe('Dgraph says [{"message":"no"}]');
  });

  test("one that is cut is an error behind the rows that came, and never a short result", async () => {
    const text = answer({ q: nodes(700) });
    for (const ends of [undefined, brokeOff()]) {
      // oxlint-disable-next-line no-await-in-loop -- one answer after another is enough here.
      const { given, failure, rowCount } = await readAll({ text: text.slice(0, -18), ends, size: 1_000 });
      expect(given.length).toBe(700);
      expect((failure as Error).message).toStartWith("The connection ended before the answer did");
      expect(rowCount).toBeUndefined();
    }
  });

  test("one that is cut before a row came is an error at once", async () => {
    const { rows } = rowsOf({ text: '{"data":{"q":[{"ui' });
    await expect(rows.begin()).rejects.toThrow("The connection ended before the answer did");
  });

  test("a stop is told at once, also where rows came", async () => {
    const stopped = new DgraphError("cancelled", "stopped");
    const { rows } = rowsOf({ text: answer({ q: nodes(5) }).slice(0, 60), ends: stopped });
    await expect(rows.begin()).rejects.toBe(stopped);
  });

  test("what is no answer of Dgraph is an error behind the rows that came", async () => {
    const { given, failure } = await readAll({ text: '{"data":{"q":[{"uid":"0x1"}],"r":5}}' });
    expect(given).toEqual([["0x1"]]);
    expect((failure as Error).message).toContain("not one of Dgraph");
    expect(((await readAll({ text: '{"status":"ok"}' })).failure as Error).message).toContain("not one of Dgraph");
  });
});

describe("the notice on a thousand nodes", () => {
  const ordered = "{ q(func: has(name), orderasc: name) { uid } }";
  const told = async (served: Served) => (await readAll(served)).notices;
  const NOTICE =
    "Dgraph gives at most 1,000 nodes to an ordered block that has no first, also where it then counts them or leaves some out, and this query reached that number, so there may be more. Add first: to the block.";

  test("is given where a list ends with its thousandth node, and not without an order or with a first", async () => {
    const text = answer({ q: nodes(1_000) });
    expect(await told({ text, query: ordered })).toEqual([NOTICE]);
    expect(await told({ text })).toEqual([]);
    expect(await told({ text, query: "{ q(func: has(name), orderasc: name, first: 1000) { uid } }" })).toEqual([]);
    expect(await told({ text: answer({ q: nodes(999) }), query: ordered })).toEqual([]);
    expect(await told({ text: answer({ q: nodes(1_001) }), query: ordered })).toEqual([]);
  });

  test("is given on the page that holds the thousandth node and on no other", async () => {
    const text = answer({ q: nodes(1_000) });
    expect(await told({ text, query: ordered, offset: 500, limit: 500 })).toEqual([NOTICE]);
    expect(await told({ text, query: ordered, offset: 0, limit: 500 })).toEqual([]);
  });

  test("is given for a list inside of a row, and for a count", async () => {
    const query = "{ q(func: has(name)) { friend (orderasc: name) { uid } } }";
    expect(await told({ text: answer({ q: [{ friend: nodes(1_000) }] }), query })).toEqual([NOTICE]);
    const counted = (fields: string) => `{ q(func: has(name), orderasc: name) { ${fields} } }`;
    expect(await told({ text: answer({ q: [{ count: 1_000 }] }), query: counted("count(uid)") })).toEqual([NOTICE]);
    expect(await told({ text: answer({ q: [{ total: 1_000 }] }), query: counted("total: count(uid)") })).toEqual([
      NOTICE,
    ]);
    const inChild = "{ q(func: has(name)) { friend (orderasc: name) { total: count(uid) } } }";
    expect(await told({ text: answer({ q: [{ friend: [{ total: 1_000 }] }] }), query: inChild })).toEqual([NOTICE]);
  });

  test("is not given for a value of a thousand that counts nothing", async () => {
    const prices = answer({ q: [{ price: 2 }, { price: 1_000 }] });
    expect(await told({ text: prices, query: "{ q(func: has(price), orderasc: price) { price } }" })).toEqual([]);
    const child = answer({ q: [{ name: "a", item: [{ stock: 1_000 }] }] });
    expect(
      await told({ text: child, query: "{ q(func: has(name), orderasc: name) { name item { stock } } }" }),
    ).toEqual([]);
  });

  test("is given where Dgraph looked at a thousand nodes and showed fewer", async () => {
    const extensions = { metrics: { num_uids: { _total: 2_000, name: 0, odd: 1_000, uid: 1_000 } } };
    expect(await told({ text: answer({ q: nodes(500) }, extensions), query: ordered })).toEqual([NOTICE]);
    expect(await told({ text: answer({ q: nodes(500) }, extensions) })).toEqual([]);
    const fewer = { metrics: { num_uids: { _total: 1_000, name: 500, uid: 500 } } };
    expect(await told({ text: answer({ q: nodes(500) }, fewer), query: ordered })).toEqual([]);
  });
});
