/**
 * A result read page by page as Studio asks for it, over the package's own transport and the patched driver, from a node
 * that speaks the protocol on 127.0.0.1 (tests/helpers/fake-peer.ts): which pages are asked for, how much of each is
 * read, and what is refused. The calls are the served record's, so every batch and every close is read as Studio's host
 * reads it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BATCH_MAX_BYTES,
  type CallContext,
  defineProvider,
  encodedRowBytes,
  type ExecuteAnswer,
  type OpenPolicy,
  type Page,
  PAGE_MAX_BYTES,
  type PageBound,
  pumpPage,
  type ResultSource,
  ROW_MAX_PARTS,
  ROW_QUEUE_BYTES,
  type RowBatch,
  staysTextWarning,
} from "@libredb/provider-sdk/calls";
import { serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { CASSANDRA_FUNCTIONS } from "../../src/overlay";
import { PAGE_BYTES, PAGE_ROWS } from "../../src/pages";
import { cassandraProviderImpl } from "../../src/provider";
import { listOf, repeated } from "../helpers/cells";
import { type CutHeads, readUnendedHead, runCutHeads } from "../helpers/cut-heads";
import { int, type PeerQuery, startFakeCassandraPeer } from "../helpers/fake-peer";
import { headOf, type RowsBody, rowsBody, TYPE } from "../helpers/rows-body";
import { callContext, EDITOR, openContext, refusalOf, rejection } from "../helpers/served";

const MIB = 1_048_576;
const EVERY_ROW: PageBound = { unlimited: true };
const COLUMNS = [
  ["n", TYPE.int],
  ["body", TYPE.varchar],
] as const;

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- the session before the node it is connected to.
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

/** One page a table answered: the rows it was asked for and had, and the length of its response. */
interface Answered {
  readonly asked: number | undefined;
  readonly rows: number;
  readonly bytes: number;
}

/** A table of rows whose `body` has the sizes `sizes`, answered as a node answers a page of it. */
function table(sizes: readonly number[]) {
  const pages: Answered[] = [];
  return {
    pages,
    answer(query: PeerQuery): boolean {
      const from = query.pageState?.readInt32BE(0) ?? 0;
      const to = Math.min(sizes.length, from + (query.pageSize ?? sizes.length));
      const body = rowsBody({
        columns: COLUMNS,
        rows: sizes.slice(from, to).map((size, index) => [int(from + index), "x".repeat(size)]),
        pageState: to < sizes.length ? int(to) : undefined,
      });
      pages.push({ asked: query.pageSize, rows: to - from, bytes: body.length });
      query.socket.write(query.resultFrame(body));
      return true;
    },
  };
}

/** A session over the served record, connected to a node that answers what `answers` answers and the driver's own reads. */
async function opened(answers: (query: PeerQuery) => boolean, policy: OpenPolicy = EDITOR) {
  const peer = await startFakeCassandraPeer("healthy", answers);
  cleanups.push(() => peer.close());
  const provider = serve(defineProvider(manifest, cassandraProviderImpl(), CASSANDRA_FUNCTIONS));
  const { handle } = await provider.open(
    openContext(policy, { host: "127.0.0.1", port: peer.port }, { statementTimeoutMs: 20_000 }),
  );
  let isClosed = false;
  const close = async () => {
    if (isClosed) return;
    isClosed = true;
    await provider.close(handle, callContext());
  };
  cleanups.push(close);
  return {
    peer,
    close,
    execute: (statement: string, page: PageBound = EVERY_ROW, ctx: CallContext = callContext()) =>
      provider.console.execute(handle, { statement, page }, ctx),
    tree: () => provider.objects!.tree!(handle, { action: "containers" }, callContext()),
  };
}

/** Only the statement `text` is answered by `answer`. */
const only =
  (text: string, answer: (query: PeerQuery) => boolean) =>
  (query: PeerQuery): boolean =>
    query.text === text && answer(query);

const sourceOf = (answer: ExecuteAnswer): ResultSource => answer.results[0] as ResultSource;

/** One page of the answer as Studio's host reads it. */
const pageOf = (answer: ExecuteAnswer, maxRows = 1_000_000, ctx = callContext()): Promise<Page> =>
  pumpPage(sourceOf(answer), { maxRows, maxBytes: PAGE_MAX_BYTES, batchMaxBytes: BATCH_MAX_BYTES }, ctx);

/** The next batch, by a pull that asks for the size of the row after it. */
const pull = (answer: ExecuteAnswer): Promise<RowBatch> =>
  sourceOf(answer).next({
    maxRows: 1_000_000,
    maxBytes: PAGE_MAX_BYTES,
    measure: encodedRowBytes,
    readsNextRowBytes: true,
  });

/** Every row of the answer as its number and the length of its body, however many bytes they are together. */
async function drained(answer: ExecuteAnswer): Promise<[unknown, number][]> {
  const rows: [unknown, number][] = [];
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- one batch after the other.
    const batch = await pull(answer);
    for (const [n, body] of batch.rows) rows.push([n, (body as string).length]);
    done = batch.done;
  }
  return rows;
}

const numbered = (sizes: readonly number[]) => sizes.map((size, index): [unknown, number] => [index, size]);
const times = (sent: readonly string[], text: string) => sent.filter((query) => query === text).length;

const SELECT = "SELECT n, body FROM app.t";
const GROUPED = "SELECT n, max(body) AS body FROM app.t GROUP BY n";

describe("a statement that reads", () => {
  test("is read to its end past the first 5000 rows, each once and in order", async () => {
    const sizes = Array.from({ length: 12_001 }, () => 10);
    const rows = table(sizes);
    const session = await opened(only(SELECT, rows.answer));

    const answer = await session.execute(SELECT);
    expect(answer.pageApplied).toBe(false);
    expect(sourceOf(answer).columns).toEqual([
      { name: "n", type: "int" },
      { name: "body", type: "varchar" },
    ]);
    // Nothing is asked for ahead of the rows Studio reads.
    expect(rows.pages.length).toBe(1);
    const page = await pageOf(answer);

    expect(page.end).toBe("done");
    expect(page.rows.map(([n]) => n)).toEqual(sizes.map((_, index) => index));
    expect(page.sourceEnd).toEqual({ rowCount: 12_001 });
    expect(rows.pages.map(({ asked, rows: had }) => [asked, had])).toEqual([
      [PAGE_ROWS, 5000],
      [PAGE_ROWS, 5000],
      [PAGE_ROWS, 2001],
    ]);
  });

  test("that ends within its first page is answered whole, with its row count", async () => {
    const session = await opened(only(SELECT, table([1, 2, 3]).answer));
    const answer = await session.execute(SELECT);
    expect(sourceOf(answer).rowCount).toBe(3);
    expect((await pageOf(answer)).sourceEnd).toBeUndefined();
  });

  test("a bounded page is asked for as many rows as it has room for, and never one more", async () => {
    const rows = table(Array.from({ length: 6000 }, () => 100));
    const session = await opened(only(SELECT, rows.answer));

    const small = await session.execute(SELECT, { limit: 501, offset: 0 });
    expect(sourceOf(small).rowCount).toBe(501);
    expect((await pageOf(small)).rows.length).toBe(501);
    expect(rows.pages.map(({ asked }) => asked)).toEqual([501]);

    rows.pages.length = 0;
    const large = await session.execute(SELECT, { limit: 5501, offset: 0 });
    const page = await pageOf(large);
    expect(page.rows.length).toBe(5501);
    expect(page.sourceEnd).toEqual({ rowCount: 5501 });
    expect(rows.pages.map(({ asked }) => asked)).toEqual([5000, 501]);
  });

  test("a page of large rows is asked for again in parts, and none longer than 4 MiB is read", async () => {
    const sizes = Array.from({ length: 60 }, () => 315_000);
    const rows = table(sizes);
    const session = await opened(only(SELECT, rows.answer));

    expect(await drained(await session.execute(SELECT))).toEqual(numbered(sizes));

    const [first, ...others] = rows.pages;
    expect(first!.bytes).toBeGreaterThan(PAGE_BYTES);
    expect(others.every(({ bytes }) => bytes <= PAGE_BYTES)).toBe(true);
    // Six rows are the 2 MiB a page is asked to take.
    expect(others.map(({ asked }) => asked)).toEqual(Array.from({ length: 10 }, () => 6));
  });

  test("a page Studio's room ends in has no page after it asked for", async () => {
    const rows = table(Array.from({ length: 1000 }, () => 315_000));
    const session = await opened(only(SELECT, rows.answer));

    const page = await pageOf(await session.execute(SELECT, { limit: 501, offset: 0 }));

    expect(page.end).toBe("byte-limit");
    expect(page.sourceEnd).toEqual({});
    const read = rows.pages.slice(1).reduce((sum, { bytes }) => sum + bytes, 0);
    expect(read).toBeLessThan(PAGE_MAX_BYTES + PAGE_BYTES);
  });

  test.each([{ sizes: [4 * MIB, 5 * MIB, 4 * MIB] }, { sizes: [1_500_000, 1_600_000, 1_500_000] }])(
    "a row that is large by itself is announced, and comes alone with the pull after that: %p",
    async ({ sizes }) => {
      const rows = table(sizes);
      const session = await opened(only(SELECT, rows.answer));
      const answer = await session.execute(SELECT);

      expect(await pull(answer)).toEqual({ rows: [], done: false, nextRowBytes: PAGE_MAX_BYTES });
      expect(rows.pages.length).toBe(1);
      const first = await pull(answer);
      expect(first.rows.map(([n]) => n)).toEqual([0]);
      expect(first.nextRowBytes).toBe(PAGE_MAX_BYTES);
      expect(rows.pages.map(({ asked }) => asked)).toEqual([PAGE_ROWS, 1]);
      expect(await drained(answer)).toEqual(numbered(sizes).slice(1));
      expect(rows.pages.map(({ asked }) => asked)).toEqual([PAGE_ROWS, 1, 1, 1]);
    },
  );

  test("an answer of one row is asked for again as it was, since the server may have read a table for it", async () => {
    const statement = "SELECT count(*), max(body) FROM app.t";
    const rows = table([5 * MIB]);
    const session = await opened(only(statement, rows.answer));
    const answer = await session.execute(statement, { limit: 501, offset: 0 });

    expect(await pull(answer)).toEqual({ rows: [], done: false, nextRowBytes: PAGE_MAX_BYTES });
    expect(await drained(answer)).toEqual([[0, 5 * MIB]]);
    expect(rows.pages.map(({ asked }) => asked)).toEqual([501, 501]);
  });

  test("groups that take up to 32 MiB are asked for again as they were, once Studio made room for them", async () => {
    const sizes = Array.from({ length: 10 }, () => 600_000);
    const rows = table(sizes);
    const session = await opened(only(GROUPED, rows.answer));
    const answer = await session.execute(GROUPED);

    expect(await pull(answer)).toEqual({ rows: [], done: false, nextRowBytes: PAGE_MAX_BYTES });
    expect(await drained(answer)).toEqual(numbered(sizes));
    expect(rows.pages.map(({ asked }) => asked)).toEqual([PAGE_ROWS, PAGE_ROWS]);
  });

  test("groups that take more come in pages of about 16 MiB, each announced, and in small ones where they are small", async () => {
    const sizes = [...Array.from({ length: 81 }, () => 600_000), ...Array.from({ length: 100 }, () => 10)];
    const rows = table(sizes);
    const session = await opened(only(GROUPED, rows.answer));
    const answer = await session.execute(GROUPED);

    const told: (number | undefined)[] = [(await pull(answer)).nextRowBytes];
    const read: number[] = [];
    for (let done = false; !done;) {
      const before = rows.pages.length;
      // oxlint-disable-next-line no-await-in-loop -- one batch after the other.
      const batch = await pull(answer);
      read.push(...batch.rows.map(([n]) => n as number));
      expect(batch.rows.length).toBeGreaterThan(0);
      // Only the last part of a page says it.
      if (rows.pages.length === before) expect(told.pop()).toBeUndefined();
      told.push(batch.nextRowBytes);
      done = batch.done;
    }
    expect(read).toEqual(sizes.map((_, index) => index));
    // By the mean of all 181 rows 62 of them would take 16 MiB. The first 62 are the large ones, of which 27 do.
    expect(rows.pages.map(({ asked }) => asked)).toEqual([PAGE_ROWS, 62, 27, 27, 27, 27, 54, 108]);
    expect(rows.pages.slice(2).every(({ bytes }) => bytes <= PAGE_MAX_BYTES / 2)).toBe(true);
    expect(told).toEqual([...Array.from({ length: 4 }, () => PAGE_MAX_BYTES), undefined, undefined, undefined]);
  });

  test("a page of groups that grew past 32 MiB is asked for again with fewer of them, and the refusal is of one row", async () => {
    const sizes = [
      ...Array.from({ length: 60 }, () => 400_000),
      ...Array.from({ length: 12 }, () => 3 * MIB),
      33 * MIB,
    ];
    const rows = table(sizes);
    const session = await opened(only(GROUPED, rows.answer));
    const answer = await session.execute(GROUPED);

    const read: unknown[] = [];
    const failure = await rejection(
      (async () => {
        // oxlint-disable-next-line no-await-in-loop -- until the row that cannot be read.
        for (;;) read.push(...(await pull(answer)).rows.map(([n]) => n));
      })(),
    );
    expect(refusalOf(failure).message).toStartWith("One row of the result takes 34 MiB");
    expect(read).toEqual(Array.from({ length: 72 }, (_, index) => index));
  });

  test("a row of more than 32 MiB is refused by its size, after the rows before it, and at every later pull", async () => {
    const rows = table([10, 33 * MIB]);
    const session = await opened(only(SELECT, rows.answer));
    const answer = await session.execute(SELECT, { limit: 1000, offset: 0 });
    const sentence =
      "One row of the result takes 34 MiB, and one of more than 32 MiB cannot be read here. Select fewer columns, or leave out the largest one.";

    const read: unknown[] = [];
    const failure = await rejection(
      (async () => {
        // oxlint-disable-next-line no-await-in-loop -- until the row that cannot be read.
        for (;;) read.push(...(await pull(answer)).rows.map(([n]) => n));
      })(),
    );
    expect(read).toEqual([0]);
    expect(refusalOf(failure)).toMatchObject({ kind: "query", message: sentence });
    const sent = rows.pages.length;
    expect(refusalOf(await rejection(pull(answer))).message).toBe(sentence);
    expect(rows.pages.length).toBe(sent);
  });

  test("a response of 32 MiB exactly is read, and one byte more is not", async () => {
    const overhead = rowsBody({ columns: COLUMNS, rows: [[int(0), ""]] }).length;
    const fits = await opened(only(SELECT, table([PAGE_MAX_BYTES - overhead]).answer));
    expect(await drained(await fits.execute(SELECT))).toEqual([[0, PAGE_MAX_BYTES - overhead]]);
    const longer = table([PAGE_MAX_BYTES - overhead + 1]);
    const past = await opened(only(SELECT, longer.answer));
    const refused = refusalOf(await rejection(past.execute(SELECT)));
    expect(refused.message).toStartWith("One row of the result takes 33 MiB");
    // Its length was known with the first response, so it is not sent for a second time.
    expect(longer.pages.length).toBe(1);
  });

  test("a response of 4 MiB exactly is read at once, and one byte more is asked for again", async () => {
    const overhead = rowsBody({
      columns: COLUMNS,
      rows: Array.from({ length: 8 }, () => [int(0), ""]),
    }).length;
    const sizes = Array.from({ length: 8 }, () => PAGE_BYTES / 8);
    sizes[0] = PAGE_BYTES / 8 - overhead;
    const fits = table(sizes);
    const session = await opened(only(SELECT, fits.answer));
    await drained(await session.execute(SELECT));
    expect(fits.pages.length).toBe(1);
    sizes[0] += 1;
    const past = table(sizes);
    const other = await opened(only(SELECT, past.answer));
    expect(await drained(await other.execute(SELECT))).toEqual(numbered(sizes));
    expect(past.pages.map(({ asked }) => asked)).toEqual([PAGE_ROWS, 3, 4, 3]);
  });

  const TINY = 10;
  const LARGE = 900_000;
  const HUGE = 3 * MIB;
  test.each<[string, number[]]>([
    [
      "tiny rows, then large ones",
      [...Array.from({ length: 6000 }, () => TINY), ...Array.from({ length: 9 }, () => LARGE)],
    ],
    [
      "large rows, then tiny ones",
      [...Array.from({ length: 9 }, () => LARGE), ...Array.from({ length: 6000 }, () => TINY)],
    ],
    ["one row of 3 MiB among tiny ones", Array.from({ length: 6000 }, (_, i) => (i === 3000 ? HUGE : TINY))],
    ["tiny and large rows in turn", Array.from({ length: 60 }, (_, i) => (i % 2 === 0 ? TINY : LARGE))],
    ["rows of 3 MiB in turn with tiny ones", Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? TINY : HUGE))],
    ["rows of every size", Array.from({ length: 300 }, (_, i) => ((i * 7919) % 97) ** 3)],
  ])("%s: every row comes once and in order, in few pages, and so do groups", async (_, sizes) => {
    const bytes = sizes.reduce((sum, size) => sum + size, 0);
    for (const statement of [SELECT, GROUPED]) {
      const rows = table(sizes);
      // oxlint-disable-next-line no-await-in-loop -- one session after the other.
      const session = await opened(only(statement, rows.answer));
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await drained(await session.execute(statement))).toEqual(numbered(sizes));

      const unread = rows.pages.filter((page) => page.bytes > PAGE_BYTES);
      // A page that is too long is asked for again at most a few times, each time for a quarter of its rows or fewer
      // where they are of one size, and what is dropped is not many times the result.
      expect(rows.pages.length).toBeLessThan(40 + bytes / MIB);
      expect(unread.reduce((sum, page) => sum + page.bytes, 0)).toBeLessThan(6 * bytes + PAGE_BYTES);
    }
  });

  test("pages without a row are gone past, and the end after one is the end", async () => {
    const answers: RowsBody[] = [
      { columns: COLUMNS, rows: [], pageState: int(1) },
      { columns: COLUMNS, rows: [], pageState: int(2) },
      { columns: COLUMNS, rows: [[int(1), "a"]], pageState: int(3) },
      { columns: COLUMNS, rows: [], pageState: int(4) },
      { columns: COLUMNS, rows: [] },
    ];
    const states: (number | undefined)[] = [];
    const session = await opened(
      only(SELECT, (query) => {
        states.push(query.pageState?.readInt32BE(0));
        query.socket.write(query.resultFrame(rowsBody(answers[states.length - 1]!)));
        return true;
      }),
    );
    const page = await pageOf(await session.execute(SELECT, { limit: 10, offset: 0 }));
    expect(page.rows).toEqual([[1, "a"]]);
    expect(page.sourceEnd).toEqual({ rowCount: 1 });
    expect(states).toEqual([undefined, 1, 2, 3, 4]);
  });

  test("an answer the server gives whole whatever it is asked for is read whole up to 32 MiB, and refused past it", async () => {
    const statement = "LIST ALL PERMISSIONS";
    // As many of these rows as are asked for would fit the longest page that is read without room for it.
    let [count, length] = [6000, 750];
    let sent = 0;
    const session = await opened(
      only(statement, (query) => {
        sent += 1;
        const rows = Array.from({ length: count }, (_, n) => [int(n), "x".repeat(length)]);
        query.socket.write(query.resultFrame(rowsBody({ columns: COLUMNS, rows })));
        return true;
      }),
    );
    expect((await drained(await session.execute(statement))).length).toBe(6000);
    expect(sent).toBe(2);

    [count, length] = [40_000, 1000];
    sent = 0;
    expect(refusalOf(await rejection(session.execute(statement))).message).toBe(
      "The server answers this statement only whole, with 40000 rows of 39 MiB, and more than 32 MiB cannot be read here. Ask for a part of it, such as the permissions of one role.",
    );
    expect(sent).toBe(1);
  });

  test("a failure in the middle is told, and no later pull reads past it", async () => {
    let sent = 0;
    const session = await opened(
      only(SELECT, (query) => {
        sent += 1;
        if (sent === 2) query.refuse(0x2200, "the table was dropped");
        else
          query.socket.write(
            query.resultFrame(rowsBody({ columns: COLUMNS, rows: [[int(sent), "a"]], pageState: int(1) })),
          );
        return true;
      }),
    );
    const answer = await session.execute(SELECT);
    expect((await pull(answer)).rows).toEqual([[1, "a"]]);
    const first = refusalOf(await rejection(pull(answer)));
    expect(first).toMatchObject({ kind: "query" });
    expect(first.message).toContain("the table was dropped");
    expect(refusalOf(await rejection(pull(answer)))).toEqual(first);
    expect(sent).toBe(2);
    expect(await sourceOf(answer).close()).toEqual({});
  });

  test("columns that change between two pages are refused", async () => {
    let sent = 0;
    const session = await opened(
      only(SELECT, (query) => {
        sent += 1;
        const columns =
          sent === 1
            ? COLUMNS
            : ([
                ["n", TYPE.int],
                ["other", TYPE.varchar],
              ] as const);
        query.socket.write(
          query.resultFrame(
            rowsBody({ columns, rows: [[int(sent), "a"]], ...(sent === 1 ? { pageState: int(1) } : {}) }),
          ),
        );
        return true;
      }),
    );
    expect(refusalOf(await rejection(pageOf(await session.execute(SELECT))))).toMatchObject({
      kind: "query",
      message:
        "The columns of the result changed while its rows were read, so the rest cannot be shown under the first ones. Run the statement again.",
    });
  });

  test("closing the result, or its call's end, asks for no further page", async () => {
    const rows = table(Array.from({ length: 12_000 }, () => 10));
    const session = await opened(only(SELECT, rows.answer));
    const closed = await session.execute(SELECT);
    expect((await pull(closed)).rows.length).toBe(5000);
    expect(await sourceOf(closed).close()).toEqual({});
    await expect(pull(closed)).rejects.toThrow();

    const abort = new AbortController();
    const aborted = await session.execute(SELECT, EVERY_ROW, { ...callContext(), signal: abort.signal });
    await pull(aborted);
    abort.abort(new Error("nobody waits"));
    await expect(pull(aborted)).rejects.toThrow("nobody waits");
    expect(rows.pages.length).toBe(2);
  });

  test("a result closed while a page too long is on its way has that page not asked for again", async () => {
    const rows = table(Array.from({ length: 5100 }, (_, n) => (n < 5000 ? 10 : 100_000)));
    let release = () => {};
    const session = await opened(
      only(SELECT, (query) => {
        if (query.pageState === undefined) return rows.answer(query);
        release = () => rows.answer(query);
        arrived.resolve();
        return true;
      }),
    );
    const arrived = Promise.withResolvers<void>();
    const answer = await session.execute(SELECT);
    await pull(answer);
    const pending = rejection(pull(answer));
    await arrived.promise;
    await sourceOf(answer).close();
    release();
    expect(refusalOf(await pending).message).toContain("The result was closed while its rows were being read.");
    expect(rows.pages.length).toBe(2);
  });

  test("a session closed between two pages has no further one sent", async () => {
    const rows = table(Array.from({ length: 12_000 }, () => 10));
    const session = await opened(only(SELECT, rows.answer));
    const answer = await session.execute(SELECT);
    await pull(answer);
    await session.close();
    await expect(pull(answer)).rejects.toThrow();
    expect(rows.pages.length).toBe(1);
  });
});

describe("a statement that does not only read", () => {
  const CONDITIONAL = "UPDATE app.t SET body = 'a' WHERE n = 1 IF body = 'b'";
  const sentence = (rest: string) => `The statement ran, but its answer ${rest}`;

  /** A session on a node that answers `CONDITIONAL` with `body`. */
  const sizes: (number | undefined)[] = [];
  const answering = (body: Buffer) =>
    opened(
      only(CONDITIONAL, (query) => {
        sizes.push(query.pageSize);
        query.socket.write(query.resultFrame(body));
        return true;
      }),
    );

  test("is sent once, and its answer is read whole past the 4 MiB of a page", async () => {
    const session = await answering(rowsBody({ columns: COLUMNS, rows: [[int(1), "x".repeat(9 * MIB)]] }));
    const answer = await session.execute(CONDITIONAL);
    expect(sourceOf(answer).rowCount).toBe(1);
    expect(await drained(answer)).toEqual([[1, 9 * MIB]]);
    expect(times(session.peer.log.queries, CONDITIONAL)).toBe(1);
  });

  test("is sent once where its answer is too long to read, and says that it ran", async () => {
    const session = await answering(rowsBody({ columns: COLUMNS, rows: [[int(1), "x".repeat(33 * MIB)]] }));
    expect(refusalOf(await rejection(session.execute(CONDITIONAL)))).toMatchObject({
      kind: "query",
      message: sentence(
        "takes 34 MiB, and one of more than 32 MiB cannot be read here. Read what it changed with a SELECT of fewer rows or columns.",
      ),
    });
    expect(times(session.peer.log.queries, CONDITIONAL)).toBe(1);
  });

  test("is not sent again for the rest of an answer that goes on", async () => {
    const session = await answering(rowsBody({ columns: COLUMNS, rows: [[int(1), "a"]], pageState: int(1) }));
    expect(refusalOf(await rejection(session.execute(CONDITIONAL))).message).toBe(
      sentence(
        "goes on after the first 1 rows, and asking for the next ones would run it again. Read what it changed with a SELECT.",
      ),
    );
    // A page that has the rows it was asked for is one Studio reads no further.
    sizes.length = 0;
    const bounded = await session.execute(CONDITIONAL, { limit: 1, offset: 0 });
    expect((await pageOf(bounded)).rows).toEqual([[1, "a"]]);
    expect(sizes).toEqual([1]);
    expect(times(session.peer.log.queries, CONDITIONAL)).toBe(2);
  });

  test("that answers no rows answers none", async () => {
    const statement = "INSERT INTO app.t (n) VALUES (1)";
    const session = await opened(
      only(statement, (query) => {
        query.socket.write(query.resultFrame(int(1)));
        return true;
      }),
    );
    const answer = await session.execute(statement);
    expect(sourceOf(answer).columns).toEqual([]);
    expect(sourceOf(answer).rowCount).toBe(0);
  });
});

describe("the connection of a response that was dropped", () => {
  const OTHER = "SELECT n, body FROM app.other";
  const long = rowsBody({
    columns: COLUMNS,
    rows: Array.from({ length: 50 }, (_, n) => [int(n), "x".repeat(200_000)]),
  });
  const short = rowsBody({ columns: COLUMNS, rows: [[int(7), "a"]] });

  test("answers a statement beside it, and the one after it, untouched", async () => {
    // Both responses leave the node as one text, cut at a length that never falls on a frame's edge.
    let held: Buffer | undefined;
    const rows = table(Array.from({ length: 50 }, () => 200_000));
    const both = Promise.withResolvers<void>();
    let first = true;
    const session = await opened((query) => {
      if (query.text !== SELECT && query.text !== OTHER) return false;
      if (!first)
        return query.text === SELECT ? rows.answer(query) : (query.socket.write(query.resultFrame(short)), true);
      const frame = query.resultFrame(query.text === SELECT ? long : short);
      if (held === undefined) {
        held = frame;
        both.resolve();
        return true;
      }
      first = false;
      const text = Buffer.concat([held, frame]);
      for (let at = 0; at < text.length; at += 65_521) query.socket.write(text.subarray(at, at + 65_521));
      return true;
    });
    const large = session.execute(SELECT);
    await both.promise;
    const small = await session.execute(OTHER);
    expect((await pageOf(small)).rows).toEqual([[7, "a"]]);
    expect(await drained(await large)).toEqual(Array.from({ length: 50 }, (_, n) => [n, 200_000]));
    expect((await pageOf(await session.execute(OTHER))).rows).toEqual([[7, "a"]]);
  });

  test("a connection that ends in the middle of a response is told, whichever part of it is read", async () => {
    // One whose rows would be read, and one that is too long, ended within its head.
    const read = rowsBody({ columns: COLUMNS, rows: [[int(1), "x".repeat(100_000)]] });
    const cuts: [Buffer, number][] = [
      [read, 50_000],
      [long, headOf({ columns: COLUMNS, rows: [] }).length - 6],
    ];
    for (const [body, at] of cuts) {
      // oxlint-disable-next-line no-await-in-loop -- one session after the other.
      const session = await opened(
        only(SELECT, (query) => {
          query.socket.end(query.resultFrame(body).subarray(0, 9 + at));
          return true;
        }),
      );
      // oxlint-disable-next-line no-await-in-loop -- one session after the other.
      expect(refusalOf(await rejection(session.execute(SELECT))).message).toBe("Socket was closed");
    }
  });

  test("a head that is itself too long fails its statement, and the connection answers the next", async () => {
    const columns = Array.from({ length: 100 }, (_, n) => [`${n}`.padEnd(60_000, "c"), TYPE.varchar] as const);
    const body = rowsBody({ columns, rows: [columns.map(() => "a")] });
    const session = await opened((query) => {
      if (query.text !== SELECT && query.text !== OTHER) return false;
      query.socket.write(query.resultFrame(query.text === SELECT ? body : short));
      return true;
    });
    expect(refusalOf(await rejection(session.execute(SELECT)))).toMatchObject({
      kind: "query",
      message: expect.stringContaining("The columns of a result take more than 4194304 bytes"),
    });
    expect((await pageOf(await session.execute(OTHER))).rows).toEqual([[7, "a"]]);
  });
});

describe("the head of a response that is dropped", () => {
  test("is read the same wherever the parts it comes in end, under Bun and under Node.js", async () => {
    const work = mkdtempSync(join(tmpdir(), "cassandra-heads-"));
    try {
      const entry = join(work, "child.ts");
      writeFileSync(
        entry,
        `import { runCutHeads } from ${JSON.stringify(join(import.meta.dir, "..", "helpers", "cut-heads.ts"))};\nconsole.log(JSON.stringify(await runCutHeads()));\n`,
      );
      await Bun.build({ entrypoints: [entry], target: "node", format: "esm", outdir: work });
      const node = Bun.spawnSync([Bun.which("node")!, join(work, "child.js")], { stderr: "inherit", timeout: 60_000 });
      const runs = [await runCutHeads(), JSON.parse(node.stdout.toString()) as CutHeads[]];
      for (const [plain, full, long, echo, changed] of runs) {
        expect(plain!.cuts).toBeGreaterThan(30);
        expect(plain!.outcomes.map((outcome) => JSON.parse(outcome))).toEqual([
          [
            { stream: 1, rows: 300, columns: ["n"] },
            { stream: 1, frameEnded: true },
            { stream: 2 },
            { stream: 2, frameEnded: true },
          ],
        ]);
        expect(full!.outcomes.map((outcome) => JSON.parse(outcome)[0])).toEqual([
          {
            stream: 1,
            rows: 60,
            columns: ["n", "\u011f\u4e16\u{1f600}", "list", "map"],
            pageState: "0123456789abcdef",
            warnings: ["a warning"],
          },
        ]);
        const refused = [
          { stream: 1, error: "The columns of a result take more than 1000 bytes" },
          { stream: 1, frameEnded: true },
          { stream: 2 },
          { stream: 2, frameEnded: true },
        ];
        expect(long!.outcomes.map((outcome) => JSON.parse(outcome))).toEqual([refused]);
        // The rows hold what would read as a result of its own: they are not looked at.
        expect(echo!.outcomes.map((outcome) => JSON.parse(outcome))).toEqual([
          [{ stream: 1, rows: 3, columns: ["n"] }, ...refused.slice(1)],
        ]);
        expect(changed!.outcomes.map((outcome) => JSON.parse(outcome)[0])).toEqual([{ stream: 1, schemaChange: 1200 }]);
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

test("a head that goes on past the bound is not waited for", async () => {
  expect(await readUnendedHead()).toBe("The columns of a result take more than 1000 bytes");
});

describe("a value read from a large result", () => {
  test("is the one a small result gives, whatever its letters", async () => {
    const letters = "\u011f\u0130\u4e16\u{1f600}\u0000\u00e9";
    const body = letters.repeat(40_000);
    const all: RowsBody["rows"] = Array.from({ length: 20 }, (_, n) => [int(n), n === 7 ? null : n === 8 ? "" : body]);
    const session = await opened(
      only(SELECT, (query) => {
        const from = query.pageState?.readInt32BE(0) ?? 0;
        const to = Math.min(all.length, from + query.pageSize!);
        const page = { columns: COLUMNS, rows: all.slice(from, to), pageState: to < all.length ? int(to) : undefined };
        query.socket.write(query.resultFrame(rowsBody(page)));
        return true;
      }),
    );
    const page = await pageOf(await session.execute(SELECT));
    expect(page.rows.map(([n]) => n)).toEqual(all.map((_, n) => n));
    expect(page.rows.every(([n, value]) => value === (n === 7 ? null : n === 8 ? "" : body))).toBe(true);
  });
});

describe("the rows of a page that waits", () => {
  test("come in parts of at most 256 KiB, and the next page is asked for after its last one", async () => {
    const sizes = Array.from({ length: 5040 }, () => 600);
    const rows = table(sizes);
    const session = await opened(only(SELECT, rows.answer));
    const answer = await session.execute(SELECT);

    const parts: number[] = [];
    const asked: number[] = [];
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- one part after the other.
      const batch = await pull(answer);
      parts.push(batch.rows.length);
      asked.push(rows.pages.length);
      done = batch.done;
    }
    // A row takes 12 bytes beside its text.
    const most = Math.floor(ROW_QUEUE_BYTES / 612);
    expect(parts).toEqual([...Array.from({ length: 11 }, () => most), 5000 - 11 * most, 40]);
    expect(asked).toEqual([...Array.from({ length: 12 }, () => 1), 2]);
    expect(await sourceOf(answer).close()).toEqual({ rowCount: 5040 });
  });

  test("of a result that ends in it are counted with the answer, and its parts are read after that", async () => {
    const sizes = [10, ROW_QUEUE_BYTES + 1, 100_000, 100_000, 100_000, 10];
    const session = await opened(only(SELECT, table(sizes).answer));
    const answer = await session.execute(SELECT);
    expect(sourceOf(answer).rowCount).toBe(6);
    const parts: unknown[] = [];
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- one part after the other.
      const batch = await pull(answer);
      parts.push(batch.rows.map(([n]) => n));
      done = batch.done;
    }
    expect(parts).toEqual([[0], [1], [2, 3], [4, 5]]);
    expect(await sourceOf(answer).close()).toEqual({});
  });

  test("are held by nobody once they were answered", async () => {
    const session = await opened(only(SELECT, table([200_000, 200_000]).answer));
    const waiting: ExecuteAnswer[] = [];
    const answered: WeakRef<object>[] = [];
    const readOne = async () => {
      const answer = await session.execute(SELECT);
      waiting.push(answer);
      answered.push(new WeakRef((await pull(answer)).rows[0]!));
    };
    // oxlint-disable-next-line no-await-in-loop -- one statement after the other.
    for (let at = 0; at < 60; at += 1) await readOne();
    await Bun.sleep(0);
    Bun.gc(true);
    expect(answered.filter((row) => row.deref() !== undefined).length).toBeLessThan(6);
    expect(await drained(waiting[0]!)).toEqual([[1, 200_000]]);
  });

  test("that cannot be read fail once and for all, in words, and the connection answers the next statement", async () => {
    const [bad, good] = ["SELECT n, body FROM app.bad", "SELECT n, body FROM app.good"];
    const cut = Buffer.from([1, 2]);
    let before: RowsBody["rows"] = [];
    const session = await opened((query) => {
      if (query.text !== bad && query.text !== good) return false;
      const rows = query.text === bad ? [...before, [cut, "cut"]] : [[int(7), "a"]];
      query.socket.write(query.resultFrame(rowsBody({ columns: COLUMNS, rows })));
      return true;
    });
    const refusal = { kind: "query", message: "Attempt to access memory outside buffer bounds" };

    expect(refusalOf(await rejection(session.execute(bad)))).toMatchObject(refusal);
    expect((await pageOf(await session.execute(good))).rows).toEqual([[7, "a"]]);

    // In a later part of a page.
    before = [[int(1), "x".repeat(ROW_QUEUE_BYTES)]];
    const answer = await session.execute(bad);
    expect((await pull(answer)).rows.map(([n]) => n)).toEqual([1]);
    expect(refusalOf(await rejection(pull(answer)))).toMatchObject(refusal);
    expect(refusalOf(await rejection(pull(answer)))).toMatchObject(refusal);
    expect(await sourceOf(answer).close()).toEqual({});
    expect((await pageOf(await session.execute(good))).rows).toEqual([[7, "a"]]);
  });

  test("are not read after the result was closed", async () => {
    const session = await opened(only(SELECT, table([200_000, 200_000]).answer));
    const closed = await session.execute(SELECT);
    await pull(closed);
    expect(await sourceOf(closed).close()).toEqual({});
    await expect(pull(closed)).rejects.toThrow();
  });
});

describe("a row with more than 250,000 items in its collections", () => {
  const WITH_LISTS = [
    ["n", TYPE.int],
    ["tags", TYPE.ints],
    ["", TYPE.lists],
    ["body", TYPE.varchar],
  ] as const;
  const NAMES = ["n", "tags", "(No column name)", "body"];
  const items = (count: number) => Buffer.concat([int(count), repeated(int(5), count)]);
  const empties = (count: number) => Buffer.concat([int(count), repeated(int(0), count)]);
  const HEAVY = empties(ROW_MAX_PARTS + 1);
  const HEAVY_TEXT = `[${"[],".repeat(ROW_MAX_PARTS)}[]]`;
  const light = (n: number) => [int(n), items(2), listOf([items(1)]), "a"];
  const warningOf = (...columns: string[]) => ({
    rowCount: expect.any(Number),
    warnings: [staysTextWarning(columns)],
  });

  /** The answer of a node with `pages`. */
  const answered = async (columns: RowsBody["columns"], pages: readonly RowsBody["rows"][]) => {
    const session = await opened(
      only(SELECT, (query) => {
        const at = query.pageState?.readInt32BE(0) ?? 0;
        const pageState = at + 1 < pages.length ? int(at + 1) : undefined;
        query.socket.write(query.resultFrame(rowsBody({ columns, rows: pages[at]!, pageState })));
        return true;
      }),
    );
    return session.execute(SELECT);
  };

  test.each([0, 1, 2])("shows them as their text beside values, as row %p of three", async (place) => {
    const heavy = [int(9), items(3), HEAVY, '"b"'];
    const answer = await answered(WITH_LISTS, [[light(0), light(1)].toSpliced(place, 0, heavy)]);
    const page = await pageOf(answer);
    expect(sourceOf(answer).columns.map(({ name }) => name)).toEqual(NAMES);
    expect(sourceOf(answer).rowCount).toBe(3);
    expect(page.rows).toEqual(
      [
        [0, [5, 5], [[5]], "a"],
        [1, [5, 5], [[5]], "a"],
      ].toSpliced(place, 0, [9, "[5,5,5]", HEAVY_TEXT, '"b"']),
    );
    expect(page.sourceEnd).toEqual({ warnings: [staysTextWarning(["tags", "(No column name)"])] });
  });

  test("names each column once over all pages, in the order of the result, and none that was null", async () => {
    const pages = [[light(0)], [[int(1), null, HEAVY, "a"]], [[int(2), items(250_001), null, "a"]], [light(3)]];
    const page = await pageOf(await answered(WITH_LISTS, pages));
    expect(page.rows.map((row) => row.map((cell) => typeof cell))).toEqual([
      ["number", "object", "object", "string"],
      ["number", "object", "string", "string"],
      ["number", "string", "object", "string"],
      ["number", "object", "object", "string"],
    ]);
    expect(page.sourceEnd).toEqual(warningOf("tags", "(No column name)"));
    const one = await pageOf(await answered(WITH_LISTS, [[light(0)], [[int(1), null, HEAVY, "a"]]]));
    expect(one.sourceEnd).toEqual(warningOf("(No column name)"));
  });

  test("in a page as small as one part is answered whole, with the warning beside it", async () => {
    const answer = await answered([["v", TYPE.flags]], [[[Buffer.alloc(ROW_MAX_PARTS + 1, 1)]]]);
    expect(answer.warnings).toEqual([staysTextWarning(["v"])]);
    const page = await pageOf(answer);
    expect(page.rows).toEqual([[`[${"true,".repeat(ROW_MAX_PARTS)}true]`]]);
    expect(page.sourceEnd).toBeUndefined();
  });

  test("whose text is longer than a page can show is refused, and never shown cut", async () => {
    const third = Buffer.alloc(8);
    third.writeDoubleBE(1 / 3);
    const doubles = Buffer.concat([int(2_000_000), repeated(third, 2_000_000)]);
    const columns = [
      ["n", TYPE.int],
      ["body", TYPE.doubles],
    ] as const;
    const answer = await answered(columns, [[[int(1), doubles]]]);
    const failure = await rejection(pageOf(answer));
    expect(failure).toMatchObject({ refusals: [{ rule: "row-over-page", pointer: "/rows/0" }] });
  });
});

test("a page of groups by a uuid and two numbers is read a part at a time", async () => {
  const statement = "SELECT id, a, b FROM app.t GROUP BY id";
  const columns = [
    ["id", TYPE.uuid],
    ["a", TYPE.int],
    ["b", TYPE.int],
  ] as const;
  const id = Buffer.from("550e8400e29b41d4a716446655440000", "hex");
  const session = await opened(
    only(statement, (query) => {
      const rows = Array.from({ length: 90_000 }, (_, n) => [id, int(n), null]);
      query.socket.write(query.resultFrame(rowsBody({ columns, rows })));
      return true;
    }),
  );
  const answer = await session.execute(statement);
  let seen = 0;
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- one part after the other.
    const batch = await pull(answer);
    // 20 bytes and 8 and 4 a row.
    expect(batch.rows.length).toBeLessThanOrEqual(ROW_QUEUE_BYTES / 32);
    for (const row of batch.rows) {
      if (row[0] !== "550e8400-e29b-41d4-a716-446655440000" || row[1] !== seen || row[2] !== null) {
        throw new Error(`row ${seen} is ${JSON.stringify(row)}`);
      }
      seen += 1;
    }
    done = batch.done;
  }
  expect(seen).toBe(90_000);
});

describe("the package's own reads", () => {
  test("an answer of more than 32 MiB is refused, naming what to do", async () => {
    let isOpened = false;
    const session = await opened((query) => {
      if (!isOpened || !query.text.includes("system_schema")) return false;
      const rows = Array.from({ length: 33 }, () => ["x".repeat(MIB)]);
      query.socket.write(query.resultFrame(rowsBody({ columns: [["keyspace_name", TYPE.varchar]], rows })));
      return true;
    });
    isOpened = true;
    expect(refusalOf(await rejection(session.tree()))).toMatchObject({
      kind: "query",
      message: expect.stringContaining(
        "The answer to a read of the server's own tables takes 34 MiB, and one of more than 32 MiB is not read here.",
      ),
    });
  });
});
