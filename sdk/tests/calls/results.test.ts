/**
 * The byte budgets, the row measure, the batch holder for rows already in memory and the result pump.
 *
 * The sources here are plain objects over arrays, honest (`rowsSource`) or scripted to answer what a source should not.
 * A row the pump measures once is told by its cells' reads: a row behind `counted` records every index read of it.
 * No test waits on a timer: every source answers at once, and a rejection is captured with a plain `await` in a `try`.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  ANSWER_LIST_MAX,
  BATCH_MAX_BYTES,
  type BatchLimit,
  type CallContext,
  type CallRefusal,
  CallRefusalError,
  type Column,
  callRefusalSentence,
  encodedRowBytes,
  encodedRowBytesWithin,
  PAGE_ENDS,
  PAGE_MAX_BYTES,
  pumpPage,
  pumpRows,
  type ResultSource,
  type RowBatch,
  rowsSource,
  sparseRowsSource,
} from "@libredb/provider-sdk/calls";
import { encodeValue, ValueCodecError } from "@libredb/provider-sdk/values";

const ONE: readonly Column[] = Object.freeze([{ name: "v" }]);
const TWO: readonly Column[] = Object.freeze([{ name: "a" }, { name: "b" }]);
const THREE: readonly Column[] = Object.freeze([{ name: "id" }, { name: "state" }, { name: "value" }]);

/** `width` columns, named by their index. */
function columnsOf(width: number): readonly Column[] {
  return Array.from({ length: width }, (_, index) => ({ name: `c${index}` }));
}

/** A one-cell row whose encoded JSON text, `["..."]`, is exactly `bytes` long. */
function rowOf(bytes: number): unknown[] {
  return ["x".repeat(bytes - 4)];
}

/** What `pump` threw, or `undefined`; settled with a plain await, never after a timer. */
async function thrownBy(pump: () => Promise<unknown>): Promise<unknown> {
  try {
    await pump();
  } catch (error) {
    return error;
  }
  return undefined;
}

interface Scripted extends ResultSource {
  readonly limits: BatchLimit[];
  closes: number;
}

/** A source that answers `answer(n, limit)` to its `n`th pull, recording each limit and counting its closes. */
function scripted(
  columns: readonly Column[],
  answer: (pull: number, limit: BatchLimit) => unknown,
  close: () => Promise<void> = async () => {},
): Scripted {
  const source: Scripted = {
    columns,
    limits: [],
    closes: 0,
    async next(limit) {
      source.limits.push(limit);
      return answer(source.limits.length - 1, limit) as RowBatch;
    },
    async close() {
      source.closes += 1;
      await close();
    },
  };
  return source;
}

/** A pull's limit as a source sees it, with `encodedRowBytes`, the rule the pump's own measure applies, as its measure. */
function limitOf(maxRows: number, maxBytes: number): BatchLimit {
  return { maxRows, maxBytes, measure: encodedRowBytes };
}

/** `cells` behind a proxy that records in `reads` every index of it that is read, in order. */
function counted(cells: unknown[], reads: string[]): unknown[] {
  return new Proxy(cells, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) reads.push(key);
      return Reflect.get(target, key, receiver);
    },
  });
}

/** Every batch `source` answers, pulled with `limit` until it says done. */
async function drain(source: ResultSource, limit: BatchLimit): Promise<RowBatch[]> {
  const batches: RowBatch[] = [];
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- a source is pulled one batch at a time, the pull being the credit.
    const batch = await source.next(limit);
    batches.push(batch);
    if (batch.done) return batches;
  }
}

const SMALL = { maxRows: 100, maxBytes: 1000, batchMaxBytes: 100 };

/** A call context that is live for an hour: its deadline far ahead, its signal never aborted. */
function live(): Pick<CallContext, "deadline" | "signal"> {
  return { deadline: Date.now() + 3_600_000, signal: new AbortController().signal };
}

describe("the byte budgets and the row measure", () => {
  test("the batch and page budgets are one MiB and 32 MiB", () => {
    expect(BATCH_MAX_BYTES).toBe(1048576);
    expect(PAGE_MAX_BYTES).toBe(33554432);
    expect(PAGE_ENDS).toEqual(["done", "row-limit", "byte-limit"]);
  });

  test("a row's size is the UTF-8 length of its encoded JSON text", () => {
    const text = (): string => randomUUID();
    const rows: unknown[][] = [
      [],
      [text(), `${text()}éß`, `${text()}€中`, `${text()}\u{1f600}\u{10348}`, '"\\\n\u0001'],
      [BigInt(2) ** BigInt(63), -(BigInt(2) ** BigInt(63)), 0, -0, 1.5, Number.NaN, Infinity, -Infinity],
      [new Uint8Array([0, 255, 7]), new Date(86_400_000), null, true, false],
      [{ a: { b: [text(), { $: text(), v: 1 }] } }, [[text()]]],
    ];
    const encoder = new TextEncoder();

    for (const row of rows) {
      expect(encodedRowBytes(row)).toBe(encoder.encode(JSON.stringify(encodeValue(row))).byteLength);
    }
    expect(encodedRowBytes([])).toBe(2);
    expect(encodedRowBytes(["\u{1f600}"])).toBe(8);
    expect(() => encodedRowBytes([new Map()])).toThrow(ValueCodecError);
  });

  test("a row's size is counted no further than a limit", () => {
    const row = ["abc", [1, 2], null];
    const size = encodedRowBytes(row);
    expect(encodedRowBytesWithin(row, size)).toBe(size);
    expect(encodedRowBytesWithin(row, size - 1)).toBe(size);
    expect(encodedRowBytesWithin(row, 5)).toBe(6);

    let read = false;
    const tail = Object.defineProperty({}, "late", { enumerable: true, get: () => (read = true) });
    expect(encodedRowBytesWithin(["x".repeat(10), tail], 10)).toBe(11);
    expect(read).toBe(false);
  });

  test("builds no text of the row it measures", () => {
    const stringify = spyOn(JSON, "stringify");
    try {
      expect(encodedRowBytes(["\u0001".repeat(1_000)])).toBe(6_004);
      expect(stringify).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
    }
  });
});

describe("rowsSource", () => {
  test("a batch held to batch.maxBytes", async () => {
    const rows = Array.from({ length: 3000 }, (_, index) => [index, `${randomUUID()}${"r".repeat(1000)}`]);
    const source = rowsSource(TWO, rows, 3000);

    expect(source.columns).toBe(TWO);
    expect(source.rowCount).toBe(3000);
    expect(rowsSource(TWO, rows).rowCount).toBeUndefined();
    const batches = await drain(source, limitOf(5000, BATCH_MAX_BYTES));
    expect(batches.length).toBeGreaterThan(2);
    for (const batch of batches) {
      const bytes = batch.rows.reduce((sum, row) => sum + encodedRowBytes(row), 0);
      expect(bytes).toBeLessThanOrEqual(BATCH_MAX_BYTES);
      expect(batch.rows.length).toBeLessThanOrEqual(5000);
    }
    expect(batches.flatMap((batch) => batch.rows)).toEqual(rows);
    expect(batches.map((batch) => batch.done)).toEqual([...batches.slice(1).map(() => false), true]);

    const byRows = await drain(rowsSource(TWO, rows), limitOf(7, BATCH_MAX_BYTES));
    expect(byRows.every((batch) => batch.rows.length <= 7)).toBe(true);
    expect(byRows.flatMap((batch) => batch.rows)).toEqual(rows);
    expect(await rowsSource(TWO, []).next(limitOf(1, 1))).toEqual({ rows: [], done: true });

    await source.close();
    const error = await thrownBy(() => source.next(limitOf(1, 1)));
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("The result source was closed, so it answers no more batches.");
  });
});

describe("pumpPage", () => {
  test("a page cut by size at page.maxBytes", async () => {
    const row = rowOf(64 * 1024);
    const exact = await pumpPage(
      rowsSource(
        ONE,
        Array.from({ length: 600 }, () => row),
      ),
      { maxRows: 100_000, maxBytes: PAGE_MAX_BYTES, batchMaxBytes: BATCH_MAX_BYTES },
      live(),
    );
    expect(exact.end).toBe("byte-limit");
    expect(exact.bytes).toBe(PAGE_MAX_BYTES);
    expect(exact.rows.length).toBe(512);

    const uneven = rowOf(64 * 1024 + 5);
    const cut = await pumpPage(
      rowsSource(
        ONE,
        Array.from({ length: 600 }, () => uneven),
      ),
      { maxRows: 100_000, maxBytes: PAGE_MAX_BYTES, batchMaxBytes: BATCH_MAX_BYTES },
      live(),
    );
    expect(cut.end).toBe("byte-limit");
    expect(cut.rows.length).toBe(Math.floor(PAGE_MAX_BYTES / (64 * 1024 + 5)));
    expect(cut.bytes).toBe(cut.rows.length * (64 * 1024 + 5));
    expect(cut.bytes).toBeLessThanOrEqual(PAGE_MAX_BYTES);
  });

  test("a page ends at its row limit or when the source is done", async () => {
    const rows = Array.from({ length: 30 }, (_, index) => [index]);
    const all = await pumpPage(rowsSource(ONE, rows), SMALL, live());
    const limited = await pumpPage(rowsSource(ONE, rows), { ...SMALL, maxRows: 12 }, live());
    const exactly = await pumpPage(rowsSource(ONE, rows), { ...SMALL, maxRows: 30 }, live());
    const empty = await pumpPage(rowsSource(ONE, []), SMALL, live());

    expect(all).toEqual({ rows, bytes: rows.reduce((sum, row) => sum + encodedRowBytes(row), 0), end: "done" });
    expect(Object.isFrozen(all)).toBe(true);
    expect(limited.rows).toEqual(rows.slice(0, 12));
    expect(limited.end).toBe("row-limit");
    expect(exactly.rows).toEqual(rows);
    expect(exactly.end).toBe("done");
    expect(empty).toEqual({ rows: [], bytes: 0, end: "done" });
  });

  test("a row larger than the batch budget comes alone, and is refused only when no page can hold it", async () => {
    const big = rowOf(300);
    const alone = await rowsSource(ONE, [big, [1]]).next(limitOf(10, 100));
    expect(alone).toEqual({ rows: [big], done: false });

    const kept = await pumpPage(rowsSource(ONE, [[1], big, [2]]), SMALL, live());
    expect(kept.rows).toEqual([[1], big, [2]]);
    expect(kept.end).toBe("done");

    const filler = Array.from({ length: 4 }, () => rowOf(80));
    const endedBefore = await pumpPage(
      rowsSource(ONE, [...filler, rowOf(900), [2]]),
      { ...SMALL, maxBytes: 1000 },
      live(),
    );
    expect(endedBefore).toEqual({ rows: filler, bytes: 320, end: "byte-limit" });

    const source = scripted(ONE, () => ({ rows: [rowOf(5000)], done: true }));
    const error = await thrownBy(() => pumpPage(source, SMALL, live()));
    expect(error).toBeInstanceOf(CallRefusalError);
    expect((error as CallRefusalError).refusals).toEqual([{ rule: "row-over-page", pointer: "/rows/0", limit: 1000 }]);
    expect(source.closes).toBe(1);
  });

  test("a pull's measure answers encodedRowBytes' count for every row within the page's limit", async () => {
    const text = (): string => randomUUID();
    const rows: unknown[][] = [
      [],
      [text(), `${text()}éß`, `${text()}€中`, `${text()}\u{1f600}\u{10348}`, '"\\\n\u0001'],
      [BigInt(2) ** BigInt(63), -(BigInt(2) ** BigInt(63)), 0, -0, 1.5, Number.NaN, Infinity, -Infinity],
      [new Uint8Array([0, 255, 7]), new Date(86_400_000), null, true, false],
      [{ a: { b: [text(), { $: text(), v: 1 }] } }, [[text()]]],
      rowOf(999),
      rowOf(1000),
    ];
    const sizes: number[] = [];
    const source = scripted(ONE, (_, limit) => {
      for (const row of rows) sizes.push(limit.measure(row));
      return { rows: [], done: true };
    });

    await pumpPage(source, { maxRows: 100, maxBytes: 1000, batchMaxBytes: 1000 }, live());

    expect(sizes).toEqual(rows.map((row) => encodedRowBytes(row)));
  });

  test("a pull's measure answers one byte more than the page's limit for a larger row, and reads none of its cells past that limit", async () => {
    const reads: string[] = [];
    const sizes: number[] = [];
    const source = scripted(TWO, (_, limit) => {
      sizes.push(limit.measure(counted(["x".repeat(2000), "y"], reads)));
      return { rows: [], done: true };
    });
    await pumpPage(source, SMALL, live());
    expect(sizes).toEqual([1001]);
    expect(reads).toEqual(["0"]);

    const pastTheLimit = scripted(TWO, () => ({ rows: [["x".repeat(2000), new Map()]], done: true }));
    const refused = await thrownBy(() => pumpPage(pastTheLimit, { ...SMALL, maxBytes: 1000 }, live()));
    expect(refused).toBeInstanceOf(CallRefusalError);
    expect((refused as CallRefusalError).refusals).toEqual([
      { rule: "row-over-page", pointer: "/rows/0", limit: 1000 },
    ]);

    const first = scripted(TWO, () => ({ rows: [[new Map(), "x".repeat(2000)]], done: true }));
    expect(await thrownBy(() => pumpPage(first, SMALL, live()))).toBeInstanceOf(ValueCodecError);
  });

  test("a batch of more than one row that holds a row larger than the page is refused over bytes without a size", async () => {
    const source = scripted(ONE, () => ({ rows: [[1], rowOf(5000)], done: true }));
    const error = await thrownBy(() => pumpPage(source, SMALL, live()));
    expect(error).toBeInstanceOf(CallRefusalError);
    expect((error as CallRefusalError).refusals).toEqual([{ rule: "batch-over-bytes", pointer: "/rows", limit: 100 }]);
    expect(source.closes).toBe(1);
  });

  test("a batch a source should not have answered is refused by name, and the source is closed once", async () => {
    const accessor = Object.defineProperty({ done: true }, "rows", { enumerable: true, get: () => [] });
    const computed = {
      rows: [[1]],
      done: false,
      get newColumns() {
        return [];
      },
      get nextRowBytes() {
        return 9;
      },
    };
    const cases: [readonly Column[], (pull: number, limit: BatchLimit) => unknown, CallRefusal[]][] = [
      [
        ONE,
        (_, limit) => ({ rows: Array.from({ length: limit.maxRows + 1 }, () => [1]), done: false }),
        [{ rule: "batch-over-rows", pointer: "/rows", limit: 100, size: 101 }],
      ],
      [
        ONE,
        () => ({ rows: [rowOf(60), rowOf(60)], done: false }),
        [{ rule: "batch-over-bytes", pointer: "/rows", limit: 100, size: 120 }],
      ],
      [
        TWO,
        () => ({ rows: [[1, 2], [1], "row", [1, 2, 3]], done: true }),
        [
          { rule: "row-not-positional", pointer: "/rows/1" },
          { rule: "row-not-positional", pointer: "/rows/2" },
          { rule: "row-not-positional", pointer: "/rows/3" },
        ],
      ],
      [ONE, () => null, [{ rule: "batch-malformed", pointer: "" }]],
      [ONE, () => [[1]], [{ rule: "batch-malformed", pointer: "" }]],
      [ONE, () => ({ rows: [], done: true, more: 1 }), [{ rule: "batch-malformed", pointer: "/more" }]],
      [ONE, () => ({ done: true }), [{ rule: "batch-malformed", pointer: "/rows" }]],
      [
        ONE,
        () => ({ rows: {}, done: "yes" }),
        [
          { rule: "batch-malformed", pointer: "/rows" },
          { rule: "batch-malformed", pointer: "/done" },
        ],
      ],
      [ONE, () => accessor, [{ rule: "batch-malformed", pointer: "/rows" }]],
      [ONE, () => ({ rows: [], done: false }), [{ rule: "batch-empty-not-done", pointer: "" }]],
      [
        ONE,
        () => ({ rows: [[1]], done: false, nextRowBytes: 0 }),
        [{ rule: "batch-malformed", pointer: "/nextRowBytes" }],
      ],
      [
        ONE,
        () => ({ rows: [[1]], done: false, nextRowBytes: "9" }),
        [{ rule: "batch-malformed", pointer: "/nextRowBytes" }],
      ],
      [
        ONE,
        () => ({ rows: [[1]], done: true, nextRowBytes: 9 }),
        [{ rule: "batch-malformed", pointer: "/nextRowBytes" }],
      ],
      [
        ONE,
        () => ({ rows: [[1, 2]], done: true, newColumns: [{ name: "w" }] }),
        [{ rule: "batch-malformed", pointer: "/newColumns" }],
      ],
      [
        ONE,
        () => computed,
        [
          { rule: "batch-malformed", pointer: "/newColumns" },
          { rule: "batch-malformed", pointer: "/nextRowBytes" },
        ],
      ],
    ];

    const results = await Promise.all(
      cases.map(async ([columns, answer, expected]) => {
        const source = scripted(columns, answer);
        return { error: await thrownBy(() => pumpPage(source, SMALL, live())), source, expected };
      }),
    );
    for (const { error, source, expected } of results) {
      expect(error).toBeInstanceOf(CallRefusalError);
      expect((error as CallRefusalError).refusals).toEqual(expected);
      expect(source.closes).toBe(1);
      expect(source.limits.length).toBe(1);
    }
    const cell = scripted(ONE, () => ({ rows: [[new Map()]], done: true }));
    expect(await thrownBy(() => pumpPage(cell, SMALL, live()))).toBeInstanceOf(ValueCodecError);
    expect(cell.closes).toBe(1);
  });

  test("a failure to pull or to close is thrown, and neither is lost", async () => {
    const pullFailure = new Error(`pull ${randomUUID()}`);
    const closeFailure = new Error(`close ${randomUUID()}`);
    const failingClose = async (): Promise<void> => {
      throw closeFailure;
    };

    const pull = scripted(ONE, () => Promise.reject(pullFailure));
    expect(await thrownBy(() => pumpPage(pull, SMALL, live()))).toBe(pullFailure);
    expect(pull.closes).toBe(1);

    const both = scripted(ONE, () => Promise.reject(pullFailure), failingClose);
    const aggregate = await thrownBy(() => pumpPage(both, SMALL, live()));
    expect(aggregate).toBeInstanceOf(AggregateError);
    expect((aggregate as AggregateError).errors).toEqual([pullFailure, closeFailure]);
    expect((aggregate as AggregateError).cause).toBe(closeFailure);
    expect(both.closes).toBe(1);

    const refusedAndClose = scripted(ONE, () => ({ rows: [], done: false }), failingClose);
    const refusedAggregate = await thrownBy(() => pumpPage(refusedAndClose, SMALL, live()));
    expect(refusedAggregate).toBeInstanceOf(AggregateError);
    const [refusal, closed] = (refusedAggregate as AggregateError).errors;
    expect(refusal).toBeInstanceOf(CallRefusalError);
    expect(closed).toBe(closeFailure);

    const afterGoodPage = scripted(ONE, () => ({ rows: [[1]], done: true }), failingClose);
    expect(await thrownBy(() => pumpPage(afterGoodPage, SMALL, live()))).toBe(closeFailure);
    expect(afterGoodPage.closes).toBe(1);
  });

  test("the limits a source is asked for are frozen and within the page", async () => {
    const inner = rowsSource(
      ONE,
      Array.from({ length: 50 }, (_, index) => rowOf(index % 2 === 0 ? 70 : 10)),
    );
    const asked: BatchLimit[] = [];
    const answered: RowBatch[] = [];
    const source: ResultSource = {
      columns: ONE,
      async next(limit) {
        asked.push(limit);
        const batch = await inner.next(limit);
        answered.push(batch);
        return batch;
      },
      close: () => inner.close(),
    };

    const page = await pumpPage(source, { maxRows: 20, maxBytes: 400, batchMaxBytes: 100 }, live());

    let rowsSoFar = 0;
    let bytesSoFar = 0;
    expect(asked.length).toBe(5);
    expect(new Set(asked.map((limit) => limit.measure)).size).toBe(5);
    for (const [pull, limit] of asked.entries()) {
      expect(Object.isFrozen(limit)).toBe(true);
      expect(limit).toEqual({
        maxRows: 20 - rowsSoFar,
        maxBytes: Math.min(100, 400 - bytesSoFar),
        measure: expect.any(Function),
        readsNextRowBytes: true,
      });
      rowsSoFar += answered[pull].rows.length;
      bytesSoFar += answered[pull].rows.reduce((sum, row) => sum + encodedRowBytes(row), 0);
    }
    expect(page.end).toBe("byte-limit");
    expect(page.bytes).toBe(400);
    expect(page.rows.length).toBe(10);
  });

  test("each pull hands the source the pump's own measure, and a row the source sized with it is not measured again", async () => {
    const reads: string[][] = [[], [], []];
    const cells = reads.map((_, index) => [randomUUID(), index]);
    const rows = cells.map((row, index) => counted(row, reads[index]));
    const wide = { maxRows: 100, maxBytes: 1000, batchMaxBytes: 1000 };

    const page = await pumpPage(rowsSource(TWO, rows), wide, live());

    expect(reads).toEqual([
      ["0", "1"],
      ["0", "1"],
      ["0", "1"],
    ]);
    expect(page.bytes).toBe(cells.reduce((sum, row) => sum + encodedRowBytes(row), 0));
    expect(page.end).toBe("done");
    expect(page.rows.length).toBe(3);
    page.rows.forEach((row, index) => {
      expect(row).toBe(rows[index]);
    });

    const unclean = scripted(ONE, (_, limit) => {
      const row = [new Map()];
      limit.measure(row);
      return { rows: [row], done: true };
    });
    expect(await thrownBy(() => pumpPage(unclean, wide, live()))).toBeInstanceOf(ValueCodecError);
    expect(unclean.closes).toBe(1);
  });

  test("a row the source did not size with its pull's measure is measured by the pump", async () => {
    const reads: string[][] = [[], [], [], []];
    const cells = reads.map((_, index) => [randomUUID(), index]);
    const rows = cells.map((row, index) => counted(row, reads[index]));
    const [first, second, third, fourth] = rows;
    const wide = { maxRows: 100, maxBytes: 1000, batchMaxBytes: 1000 };
    const source = scripted(TWO, (pull, limit) => {
      if (pull === 0) {
        limit.measure([...cells[0]]);
        limit.measure(second);
        return { rows: [first], done: false };
      }
      limit.measure(third);
      return { rows: [second, third, third, fourth], done: true };
    });

    const page = await pumpPage(source, wide, live());

    expect(reads).toEqual([
      ["0", "1"],
      ["0", "1", "0", "1"],
      ["0", "1", "0", "1"],
      ["0", "1"],
    ]);
    const honest = await pumpPage(rowsSource(TWO, [cells[0], cells[1], cells[2], cells[2], cells[3]]), wide, live());
    expect(page.bytes).toBe(honest.bytes);
    expect(page.end).toBe(honest.end);
    expect(page.rows).toEqual(honest.rows);
    expect(source.closes).toBe(1);
  });

  test("a pull's measure called after its pull answered is refused by name", async () => {
    const sentence =
      "A pull's row measure was called after its pull answered, a defect of the result source: a source sizes each row with the measure of the pull that answers it.";
    const kept: BatchLimit[] = [];
    const late = scripted(ONE, (pull, limit) => {
      kept.push(limit);
      if (pull === 1) kept[0].measure([1]);
      return { rows: [[pull]], done: false };
    });

    const error = await thrownBy(() => pumpPage(late, SMALL, live()));

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(sentence);
    expect(late.limits.length).toBe(2);
    expect(late.closes).toBe(1);

    const ended: BatchLimit[] = [];
    const page = await pumpPage(
      scripted(ONE, (_, limit) => {
        ended.push(limit);
        return { rows: [[1]], done: true };
      }),
      SMALL,
      live(),
    );
    expect(page.rows).toEqual([[1]]);
    expect(() => ended[0].measure([1])).toThrow(sentence);
  });

  test("a pump limit that is not a positive safe integer is refused before any pull", async () => {
    const bad = [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, undefined];
    const names = ["maxRows", "maxBytes", "batchMaxBytes"] as const;

    const results = await Promise.all(
      names.flatMap((name) =>
        bad.map(async (value) => {
          const source = scripted(ONE, () => ({ rows: [], done: true }));
          const error = await thrownBy(() => pumpPage(source, { ...SMALL, [name]: value } as typeof SMALL, live()));
          return { name, error, source };
        }),
      ),
    );
    for (const { name, error, source } of results) {
      expect(error).toBeInstanceOf(RangeError);
      expect((error as RangeError).message).toBe(`The pump limit ${name} must be a positive safe integer.`);
      expect(source.limits.length).toBe(0);
      expect(source.closes).toBe(1);
    }
  });

  test("the pump pulls no batch once the call's signal aborted or its deadline passed, and closes the source once", async () => {
    const reason = new Error(randomUUID());
    const abortedSource = scripted(ONE, () => ({ rows: [[1]], done: true }));
    const abortedError = await thrownBy(() =>
      pumpPage(abortedSource, SMALL, { deadline: Date.now() + 3_600_000, signal: AbortSignal.abort(reason) }),
    );
    expect(abortedError).toBeInstanceOf(CallRefusalError);
    expect((abortedError as CallRefusalError).refusals).toEqual([{ rule: "call-signal-aborted", pointer: "/signal" }]);
    expect((abortedError as CallRefusalError).cause).toBe(reason);
    expect(abortedSource.limits.length).toBe(0);
    expect(abortedSource.closes).toBe(1);

    const pastSource = scripted(ONE, () => ({ rows: [[1]], done: true }));
    const pastError = await thrownBy(() =>
      pumpPage(pastSource, SMALL, { deadline: Date.now() - 1, signal: new AbortController().signal }),
    );
    expect(pastError).toBeInstanceOf(CallRefusalError);
    expect((pastError as CallRefusalError).refusals).toEqual([{ rule: "call-deadline-passed", pointer: "/deadline" }]);
    expect((pastError as CallRefusalError).cause).toBeUndefined();
    expect(pastSource.limits.length).toBe(0);
    expect(pastSource.closes).toBe(1);

    const unreadable = scripted(ONE, () => ({ rows: [[1]], done: true }));
    const rangeError = await thrownBy(() =>
      pumpPage(unreadable, SMALL, { deadline: Number.NaN, signal: new AbortController().signal }),
    );
    expect(rangeError).toBeInstanceOf(RangeError);
    expect(unreadable.limits.length).toBe(0);
    expect(unreadable.closes).toBe(1);
  });

  test("a call signal that aborts during a page stops the pump before its next pull", async () => {
    const controller = new AbortController();
    const reason = new Error(randomUUID());
    const source = scripted(ONE, () => {
      controller.abort(reason);
      return { rows: [[1]], done: false };
    });
    const error = await thrownBy(() =>
      pumpPage(source, SMALL, { deadline: Date.now() + 3_600_000, signal: controller.signal }),
    );
    expect(error).toBeInstanceOf(CallRefusalError);
    expect((error as CallRefusalError).refusals).toEqual([{ rule: "call-signal-aborted", pointer: "/signal" }]);
    expect((error as CallRefusalError).cause).toBe(reason);
    expect(source.limits.length).toBe(1);
    expect(source.closes).toBe(1);

    const closeFailure = new Error(randomUUID());
    const failing = new AbortController();
    const failingSource = scripted(
      ONE,
      () => {
        failing.abort(reason);
        return { rows: [[1]], done: false };
      },
      async () => {
        throw closeFailure;
      },
    );
    const aggregate = await thrownBy(() =>
      pumpPage(failingSource, SMALL, { deadline: Date.now() + 3_600_000, signal: failing.signal }),
    );
    expect(aggregate).toBeInstanceOf(AggregateError);
    const [refusal, closed] = (aggregate as AggregateError).errors;
    expect(refusal).toBeInstanceOf(CallRefusalError);
    expect((refusal as CallRefusalError).refusals).toEqual([{ rule: "call-signal-aborted", pointer: "/signal" }]);
    expect(closed).toBe(closeFailure);
    expect(failingSource.limits.length).toBe(1);
    expect(failingSource.closes).toBe(1);
  });

  test("every call refusal of a batch is worded with its counts", () => {
    expect(callRefusalSentence({ rule: "batch-over-bytes", pointer: "/rows", limit: 100, size: 120 })).toBe(
      'The batch a result source answered holds 120 bytes of rows at "/rows", in more than one row, over its limit of 100 bytes.',
    );
    expect(callRefusalSentence({ rule: "row-over-page", pointer: "/rows/0", limit: 1000, size: 1001 })).toBe(
      'The row at "/rows/0" of a batch is 1001 bytes, over a whole page\'s limit of 1000 bytes, so no page can hold it.',
    );
  });
});

describe("a batch that says the size of the next row", () => {
  test("may hold no row, once, before the pull that brings the row", async () => {
    const batches = [
      { rows: [[1]], done: false, nextRowBytes: 40 },
      { rows: [rowOf(40)], done: false },
      { rows: [], done: false, nextRowBytes: 50 },
      { rows: [rowOf(50)], done: true },
    ];
    const source = scripted(ONE, (pull) => batches[pull]);
    const page = await pumpPage(source, SMALL, live());

    expect(page.rows).toEqual([[1], rowOf(40), rowOf(50)]);
    expect(page.end).toBe("done");
    expect(source.limits.length).toBe(4);
  });

  test("is refused where the pull after it brings no row either", async () => {
    const source = scripted(ONE, (pull) =>
      // The third pull, which a pump that refuses the second batch never makes, ends the result.
      pull < 2 ? { rows: [], done: false, nextRowBytes: 50 } : { rows: [], done: true },
    );
    const error = await thrownBy(() => pumpPage(source, SMALL, live()));

    expect((error as CallRefusalError).refusals).toEqual([{ rule: "batch-empty-not-done", pointer: "" }]);
    expect(source.limits.length).toBe(2);
    expect(source.closes).toBe(1);
  });
});

describe("a batch that adds columns", () => {
  /** A source of sparse rows under one column, that answers `batches` one by one. */
  function sparse(...batches: unknown[]): Scripted {
    return Object.assign(
      scripted(ONE, (pull) => batches[pull]),
      { sparseRows: true },
    );
  }

  test("widens the rows from it on, and its columns are handed on with its rows and are the page's", async () => {
    const [first, second] = [{ name: "later", type: "text" }, { name: "last" }];
    const batches: RowBatch[] = [
      { rows: [[1], [2]], done: false },
      {
        rows: [
          [3, "a"],
          [undefined, "b"],
        ],
        done: false,
        newColumns: [first],
      },
      { rows: [[4, undefined]], done: false, newColumns: [] },
      { rows: [[5, "c", true]], done: true, newColumns: [second] },
    ];
    const taken: [number, readonly Column[]][] = [];
    const pumped = await pumpRows(sparse(...batches), SMALL, live(), (rows, _, newColumns) => {
      taken.push([rows.length, newColumns]);
    });

    expect(taken).toEqual([
      [2, []],
      [2, [first]],
      [1, []],
      [1, [second]],
    ]);
    // A row is measured as wide as the result was with its batch.
    const sizes = batches.flatMap(({ rows }) => rows).map((row) => encodedRowBytes(row.map((cell) => cell ?? null)));
    const bytes = sizes.reduce((sum, size) => sum + size, 0);
    expect(pumped).toEqual({ rows: 6, bytes, end: "done", newColumns: [first, second] });
    const page = await pumpPage(sparse(...batches), SMALL, live());
    expect(page.newColumns).toEqual([first, second]);
    expect(
      Object.hasOwn(await pumpPage(sparse(batches[0], { rows: [], done: true }), SMALL, live()), "newColumns"),
    ).toBe(false);
  });

  test("hands on a list of its own, whatever the source does with the ones it answered", async () => {
    const [second, third] = [{ name: "second" }, { name: "third" }];
    // One list for every batch, whose own walk says something else.
    const reused = Object.assign([second], { [Symbol.iterator]: () => [{ name: "other" }][Symbol.iterator]() });
    const columns: Column[] = [{ name: "v" }];
    const source = {
      ...scripted(columns, (pull) => {
        if (pull === 0) return { rows: [[1, 2]], done: false, newColumns: reused };
        columns.push(third);
        reused[0] = third;
        return { rows: [[1, 2, 3]], done: true, newColumns: reused };
      }),
      sparseRows: true as const,
    };
    const taken: (readonly Column[])[] = [];
    const pumped = await pumpRows(source, SMALL, live(), (_, __, newColumns) => {
      taken.push(newColumns);
    });

    expect(taken.map((list) => [...list])).toEqual([[second], [third]]);
    expect(pumped.newColumns).toEqual([second, third]);
  });

  test("adds none to a page that its rows no longer fit", async () => {
    const wide = { rows: [[1, "x".repeat(60)]], done: false, newColumns: [{ name: "later" }] };
    const source = sparse({ rows: [["y".repeat(60)]], done: false }, wide);
    const page = await pumpPage(source, { ...SMALL, maxBytes: 100 }, live());

    expect(page).toEqual({ rows: [["y".repeat(60)]], bytes: 64, end: "byte-limit" });
  });

  test("is refused by name where its columns cannot be read as the result's", async () => {
    const accessor = Object.defineProperty({}, "name", { enumerable: true, get: () => "later" });
    const many = Array.from({ length: ANSWER_LIST_MAX.columns }, (_, index) => ({ name: `c${index}` }));
    const cases: [unknown, string][] = [
      ["later", "/newColumns"],
      [[{ name: "v" }], "/newColumns/0/name"],
      [[{ name: "later" }, { name: "later" }], "/newColumns/1/name"],
      [[{ name: "" }], "/newColumns/0/name"],
      [[{}], "/newColumns/0/name"],
      [[accessor], "/newColumns/0/name"],
      [[{ name: "later", vector: { kind: "round" } }], "/newColumns/0/vector/kind"],
      // One column is the result's own, so as many as a result may have are one too many.
      [many, "/newColumns"],
    ];
    const refused = await Promise.all(
      cases.map(async ([newColumns]) => {
        const source = sparse({ rows: [[1, 2]], done: true, newColumns });
        const error = await thrownBy(() => pumpPage(source, SMALL, live()));
        expect(source.closes).toBe(1);
        return (error as CallRefusalError).refusals[0];
      }),
    );
    expect(refused).toEqual(cases.map(([, pointer]) => ({ rule: "batch-malformed", pointer })));
  });

  test("is refused where it holds no row, and a row as wide as before is no row of it", async () => {
    const newColumns = [{ name: "later" }];
    const empty = await thrownBy(() => pumpPage(sparse({ rows: [], done: true, newColumns }), SMALL, live()));
    expect((empty as CallRefusalError).refusals).toEqual([{ rule: "batch-malformed", pointer: "/newColumns" }]);

    const narrow = await thrownBy(() => pumpPage(sparse({ rows: [[1]], done: true, newColumns }), SMALL, live()));
    expect((narrow as CallRefusalError).refusals).toEqual([{ rule: "row-not-positional", pointer: "/rows/0" }]);

    const batches = [
      { rows: [[1, 2]], done: false, newColumns },
      { rows: [[1]], done: true },
    ];
    const later = await thrownBy(() => pumpPage(sparse(...batches), SMALL, live()));
    expect((later as CallRefusalError).refusals).toEqual([{ rule: "row-not-positional", pointer: "/rows/0" }]);
  });

  test("is refused under a name that a batch before it added", async () => {
    const batches = [
      { rows: [[1, 2]], done: false, newColumns: [{ name: "later" }] },
      { rows: [[1, 2, 3]], done: true, newColumns: [{ name: "later" }] },
    ];
    const error = await thrownBy(() => pumpPage(sparse(...batches), SMALL, live()));
    expect((error as CallRefusalError).refusals).toEqual([{ rule: "batch-malformed", pointer: "/newColumns/0/name" }]);
  });
});

describe("pumpRows", () => {
  test("each batch is handed on in order as it is read, and none is kept", async () => {
    const rows = Array.from({ length: 30 }, (_, index) => [index, randomUUID()]);
    const pulled: number[] = [];
    const taken: (readonly (readonly unknown[])[])[] = [];
    const sizes: number[] = [];
    const inner = rowsSource(TWO, rows);
    const source: ResultSource = {
      columns: TWO,
      async next(limit) {
        pulled.push(taken.length);
        return inner.next(limit);
      },
      close: () => inner.close(),
    };

    const pumped = await pumpRows(source, { ...SMALL, maxBytes: 100_000 }, live(), (batch, bytes) => {
      taken.push(batch);
      sizes.push(bytes);
    });

    expect(taken.length).toBeGreaterThan(5);
    // With each batch comes what its rows take of the page.
    expect(sizes).toEqual(taken.map((batch) => batch.reduce((sum, row) => sum + encodedRowBytes(row), 0)));
    // The rows of one pull were handed on before the next pull began.
    expect(pulled).toEqual(taken.map((_, index) => index));
    expect(taken.flat()).toEqual(rows);
    expect(taken.flat().every((row, index) => row === rows[index])).toBe(true);
    expect(pumped).toEqual({
      rows: 30,
      bytes: rows.reduce((sum, row) => sum + encodedRowBytes(row), 0),
      end: "done",
    });
    expect(Object.isFrozen(pumped)).toBe(true);
  });

  test("it ends where a page ends: at the row limit, at the byte limit and when the source is done", async () => {
    const rows = Array.from({ length: 30 }, () => rowOf(50));
    const limits = [
      { ...SMALL, maxRows: 12, maxBytes: 100_000 },
      { ...SMALL, maxBytes: 520 },
      { ...SMALL, maxBytes: 100_000 },
    ];

    const both = await Promise.all(
      limits.map(async (limit) => {
        const taken: (readonly unknown[])[] = [];
        const pumped = await pumpRows(rowsSource(ONE, rows), limit, live(), (batch) => {
          taken.push(...batch);
        });
        return { page: await pumpPage(rowsSource(ONE, rows), limit, live()), pumped, taken };
      }),
    );

    expect(both.map(({ page }) => page.end)).toEqual(["row-limit", "byte-limit", "done"]);
    for (const { page, pumped, taken } of both) {
      expect(taken).toEqual([...page.rows]);
      expect(pumped).toEqual({ rows: page.rows.length, bytes: page.bytes, end: page.end });
    }
  });

  test("an empty result hands on nothing", async () => {
    const taken: unknown[] = [];
    const pumped = await pumpRows(rowsSource(ONE, []), SMALL, live(), (batch) => {
      taken.push(batch);
    });

    expect(taken).toEqual([]);
    expect(pumped).toEqual({ rows: 0, bytes: 0, end: "done" });
  });

  test("a taker that fails ends the pump, and the source is closed once", async () => {
    const failure = new Error(randomUUID());
    const source = scripted(ONE, () => ({ rows: [[1]], done: false }));
    const error = await thrownBy(() =>
      pumpRows(source, SMALL, live(), () => {
        throw failure;
      }),
    );

    expect(error).toBe(failure);
    expect(source.limits.length).toBe(1);
    expect(source.closes).toBe(1);
  });
});

describe("what a source says as it closes", () => {
  test("it is the page's sourceEnd, and a source that says nothing states none", async () => {
    const said = {
      rowCount: 3_000_000,
      warnings: [{ message: randomUUID(), code: "01000", severity: "NOTICE" }],
      laterResults: 2,
      boundApplied: true,
      sessionState: "not-in-transaction",
    } as const;
    const speaking = (): ResultSource => ({ ...rowsSource(ONE, [[1]]), close: async () => said });

    expect((await pumpPage(speaking(), SMALL, live())).sourceEnd).toEqual(said);
    expect((await pumpRows(speaking(), SMALL, live(), () => {})).sourceEnd).toEqual(said);
    expect("sourceEnd" in (await pumpPage(rowsSource(ONE, [[1]]), SMALL, live()))).toBe(false);
  });

  test("a close that answers anything else is refused by name", async () => {
    const refusal = (pointer: string, name?: string): CallRefusal[] => [
      { rule: "close-answer-unreadable", pointer, ...(name === undefined ? {} : { name }) },
    ];
    const answers: [unknown, CallRefusal[]][] = [
      [1, refusal("")],
      [null, refusal("")],
      [{ rowCount: -1 }, refusal("/rowCount")],
      [{ laterResults: "2" }, refusal("/laterResults")],
      [{ boundApplied: false }, refusal("/boundApplied")],
      [{ sessionState: "open" }, refusal("/sessionState")],
      [{ warnings: "text" }, refusal("/warnings")],
      [{ warnings: [{ message: 1 }] }, refusal("/warnings/0/message")],
      [{ rows: 1 }, refusal("/rows", "rows")],
    ];

    const refused = await Promise.all(
      answers.map(([answer]) =>
        thrownBy(() => pumpPage({ ...rowsSource(ONE, [[1]]), close: async () => answer as undefined }, SMALL, live())),
      ),
    );

    for (const [index, error] of refused.entries()) {
      expect(error).toBeInstanceOf(CallRefusalError);
      expect((error as CallRefusalError).refusals).toEqual(answers[index]![1]);
    }
  });

  test("a failure to pull is thrown as itself, whatever the close said", async () => {
    const failure = new Error(randomUUID());
    const source: ResultSource = {
      columns: ONE,
      next: () => Promise.reject(failure),
      close: async () => ({ warnings: [{ message: randomUUID() }] }),
    };

    expect(await thrownBy(() => pumpPage(source, SMALL, live()))).toBe(failure);
  });
});

test("a source over rows already in memory says that its statement runs whole, for it has ended", () => {
  for (const source of [rowsSource(THREE, []), sparseRowsSource(THREE, [], 2)]) {
    expect(Object.getOwnPropertyDescriptor(source, "runsWhole")?.value).toBe(true);
  }
});

describe("sparse rows", () => {
  test("sparseRowsSource states sparseRows on its source, and rowsSource does not", async () => {
    const rows = [
      [randomUUID(), undefined, 1],
      [randomUUID(), "Fault", undefined],
    ];
    const source = sparseRowsSource(THREE, rows, 2);

    expect(Object.getOwnPropertyDescriptor(source, "sparseRows")).toEqual({
      value: true,
      writable: false,
      enumerable: true,
      configurable: false,
    });
    expect(source.columns).toBe(THREE);
    expect(source.rowCount).toBe(2);
    expect(Object.hasOwn(sparseRowsSource(THREE, rows), "rowCount")).toBe(false);
    expect(Object.hasOwn(rowsSource(THREE, rows), "sparseRows")).toBe(false);
    // A hand-made limit whose measure writes null in each absent place, as the pump's measure of a sparse pull does.
    const nulled = (row: readonly unknown[]): number => encodedRowBytes(row.map((cell) => cell ?? null));
    const batches = await drain(source, { maxRows: 1, maxBytes: BATCH_MAX_BYTES, measure: nulled });
    expect(batches.flatMap((batch) => batch.rows)).toEqual(rows);
    expect(batches[0].rows[0]).toBe(rows[0]);
  });

  test("a sparse result's absent cell is pumped as it is and measured as null", async () => {
    const row = ["a", undefined, 1];
    const page = await pumpPage(sparseRowsSource(THREE, [row]), SMALL, live());

    expect(page.rows[0]).toBe(row);
    expect(Object.hasOwn(page.rows[0], 1)).toBe(true);
    expect(page.rows[0][1]).toBeUndefined();
    expect(page.bytes).toBe(encodedRowBytes(["a", null, 1]));
    expect(page.bytes).toBe(12);

    // The pump reads the statement on the source, by its own data descriptor, whatever built the source.
    const stated = scripted(THREE, () => ({ rows: [row], done: true }));
    const page2 = await pumpPage(Object.assign(stated, { sparseRows: true }), SMALL, live());
    expect(page2.rows).toEqual([row]);
    expect(page2.bytes).toBe(12);
  });

  test("an undefined cell in a result that does not state sparseRows is refused by the codec's sentence", async () => {
    const reads = { count: 0 };
    const getter = scripted(THREE, () => ({ rows: [["a", undefined, 1]], done: true }));
    Object.defineProperty(getter, "sparseRows", {
      enumerable: true,
      get() {
        reads.count += 1;
        return true;
      },
    });
    const sources: Scripted[] = [
      scripted(THREE, () => ({ rows: [["a", undefined, 1]], done: true })),
      Object.assign(
        scripted(THREE, () => ({ rows: [["a", undefined, 1]], done: true })),
        { sparseRows: false },
      ),
      getter,
    ];
    for (const source of [rowsSource(THREE, [["a", undefined, 1]]), ...sources]) {
      // oxlint-disable-next-line no-await-in-loop -- one source at a time, each pumped and closed before the next.
      const error = await thrownBy(() => pumpPage(source, SMALL, live()));
      expect(error).toBeInstanceOf(ValueCodecError);
      expect((error as ValueCodecError).message).toBe('The value codec cannot encode undefined, at "/1".');
    }
    expect(reads.count).toBe(0);
    expect(sources.map((source) => source.closes)).toEqual([1, 1, 1]);
  });

  test("a sparse result still refuses undefined inside a cell, an array hole and a row of another width", async () => {
    const nested = await thrownBy(() => pumpPage(sparseRowsSource(THREE, [["a", [1, undefined], 1]]), SMALL, live()));
    expect(nested).toBeInstanceOf(ValueCodecError);
    expect((nested as ValueCodecError).message).toBe('The value codec cannot encode undefined, at "/1/1".');

    const holed: unknown[] = new Array(3);
    holed[0] = "a";
    holed[2] = 1;
    const hole = await thrownBy(() => pumpPage(sparseRowsSource(THREE, [holed]), SMALL, live()));
    expect(hole).toBeInstanceOf(ValueCodecError);
    expect((hole as ValueCodecError).message).toBe('The value codec cannot encode an array hole, at "/1".');

    const short = await thrownBy(() => pumpPage(sparseRowsSource(THREE, [["a", undefined]]), SMALL, live()));
    expect(short).toBeInstanceOf(CallRefusalError);
    expect((short as CallRefusalError).refusals).toEqual([{ rule: "row-not-positional", pointer: "/rows/0" }]);
  });

  test("a row of absent cells never measures under five bytes a column and one", async () => {
    for (const width of [1, 2, 5, 14]) {
      const absent = Array.from({ length: width }, () => undefined);
      const nulls = Array.from({ length: width }, () => null);
      const sizes: number[] = [];
      const source = Object.assign(
        scripted(columnsOf(width), (_, limit) => {
          sizes.push(limit.measure(absent));
          return { rows: [absent], done: true };
        }),
        { sparseRows: true },
      );

      // oxlint-disable-next-line no-await-in-loop -- one width at a time, each source pumped on its own.
      const page = await pumpPage(source, SMALL, live());

      expect(sizes).toEqual([5 * width + 1]);
      expect(page.bytes).toBe(5 * width + 1);
      expect(page.bytes).toBe(encodedRowBytes(nulls));
    }
  });

  test("a sparse pull's measure answers the size of the row with null in each absent place, within the page's limit", async () => {
    const text = (): string => randomUUID();
    const rows: unknown[][] = [
      [text(), undefined, 1],
      [undefined, { a: [text(), null] }, BigInt(2) ** BigInt(63)],
      [undefined, undefined, `${text()}\u{1f600}`],
      [new Uint8Array([1, 2]), new Date(86_400_000), undefined],
      [undefined, "x".repeat(990), undefined],
    ];
    const sizes: number[] = [];
    const source = Object.assign(
      scripted(THREE, (_, limit) => {
        for (const row of rows) sizes.push(limit.measure(row));
        return { rows: [], done: true };
      }),
      { sparseRows: true },
    );

    await pumpPage(source, { maxRows: 100, maxBytes: 1000, batchMaxBytes: 1000 }, live());

    const nulled = rows.map((row) => row.map((cell) => (cell === undefined ? null : cell)));
    expect(sizes).toEqual([...nulled.slice(0, 4).map((row) => encodedRowBytes(row)), 1001]);
    expect(encodedRowBytes(nulled[4])).toBeGreaterThan(1000);
  });
});
