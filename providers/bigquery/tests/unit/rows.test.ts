/**
 * The rows of a statement read as they are asked for: when a page is asked for, how a large row is announced, what a
 * result says with its answer and what as it closes, and how it ends.
 */
import { describe, expect, test } from "bun:test";
import { PAGE_MAX_BYTES, type ResultSource } from "@libredb/provider-sdk/calls";
import { BigQueryTransportFailure } from "../../src/transport-failures";
import { allOf, LIMIT, MIB, pageText, type Scripted, sessionOver, wireRow } from "../helpers/scripted-result";

const BILLED = { message: "Processed 1 KB, billed 2 KB", severity: "info" };
const rowsOf = (from: number, count: number, text = "") =>
  Array.from({ length: count }, (_, at) => wireRow(from + at, text));
const valuesOf = (from: number, count: number, text = "") =>
  Array.from({ length: count }, (_, at) => [String(from + at), text]);

async function opened(script: readonly Scripted[], signal?: AbortSignal) {
  const session = await sessionOver(script);
  const answer = await session.execute(signal);
  return { ...session, answer, source: answer.results[0] as ResultSource };
}
const failureOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );
/** Pulls until the source fails, and answers how. */
async function failureOfRows(source: ResultSource): Promise<unknown> {
  return failureOf(allOf(source));
}

describe("a small result", () => {
  test("is answered whole, with its count and its warnings, and says nothing as it closes", async () => {
    const { source, answer, asked } = await opened([{ text: pageText(rowsOf(1, 3, "a"), { total: 3 }) }]);
    expect(source).toMatchObject({ rowCount: 3, runsWhole: true });
    expect(source.columns).toEqual([
      { name: "id", type: "INT64" },
      { name: "t", type: "STRING" },
    ]);
    expect(answer.warnings).toEqual([BILLED]);
    expect((await source.next(LIMIT)).rows).toEqual(valuesOf(1, 3, "a"));
    expect(await source.close()).toBeUndefined();
    expect(asked[0]?.body).toMatchObject({ maxResults: 10_000 });
  });

  test("may have its columns and its job behind the rows", async () => {
    const {
      schema,
      jobReference,
      rows: _,
      ...rest
    } = JSON.parse(pageText([], { total: 2 })) as Record<string, unknown>;
    const text = JSON.stringify({
      rows: JSON.parse(`[${rowsOf(1, 2, "b")}]`) as unknown,
      ...rest,
      schema,
      jobReference,
    });
    const { source } = await opened([{ text }]);
    expect((await allOf(source)).rows).toEqual(valuesOf(1, 2, "b"));
  });

  test("of a write is the count of its rows and no column, though the table's columns come with it", async () => {
    const { source } = await opened([{ text: pageText(rowsOf(1, 2), { after: { numDmlAffectedRows: "7" } }) }]);
    expect(source).toMatchObject({ columns: [], rowCount: 7 });
    expect((await allOf(source)).rows).toEqual([[], []]);
  });
});

describe("a result of several pages", () => {
  test("of a write is counted by the rows it changed, though only the poll says them", async () => {
    const running = JSON.stringify({ jobComplete: false, jobReference: { jobId: "j1" } });
    const { source, asked } = await opened([
      { text: running },
      { text: pageText(rowsOf(1, 1), { token: "p2", total: 9, after: { numDmlAffectedRows: "7" } }) },
      { text: pageText([]) },
    ]);
    expect(source).toMatchObject({ columns: [], rowCount: 7 });
    expect((await allOf(source)).rows).toEqual([[]]);
    expect(asked).toHaveLength(3);
  });

  test("is one of more than 1 MiB, whose rows are made as they are asked for", async () => {
    const { source } = await opened([{ text: pageText(rowsOf(0, 1_100, "x".repeat(1_000)), { total: 1_100 }) }]);
    expect((await source.next(LIMIT)).rows.length).toBeLessThan(100);
  });

  test("states the time its statement took", async () => {
    const { answer } = await opened([
      { text: pageText(rowsOf(1, 1), { token: "p2" }), asked: () => Bun.sleepSync(20) },
    ]);
    expect(answer.executionTimeMs).toBeGreaterThanOrEqual(20);
  });

  test("is answered with its first page, and a page is asked for only once the rows before it were taken", async () => {
    const { source, answer, asked } = await opened([
      { text: pageText(rowsOf(0, 500), { token: "p2", total: 502 }) },
      { text: pageText(rowsOf(500, 1), { token: "p3", total: 502 }) },
      { text: pageText(rowsOf(501, 1), { total: 502 }) },
    ]);
    expect(source).toMatchObject({ rowCount: 502, runsWhole: true });
    expect(answer.warnings).toEqual([BILLED]);
    expect((await source.next({ ...LIMIT, maxRows: 499 })).rows).toEqual(valuesOf(0, 499));
    expect((await source.next(LIMIT)).rows).toEqual(valuesOf(499, 1));
    expect(asked).toHaveLength(1);
    expect((await source.next(LIMIT)).rows).toEqual(valuesOf(500, 1));
    expect(asked).toHaveLength(2);
    expect((await allOf(source)).rows).toEqual(valuesOf(501, 1));
    expect(asked.map(({ url }) => url.searchParams.get("pageToken"))).toEqual([null, "p2", "p3"]);
    expect(asked[1]?.url.pathname).toEndWith("/projects/my-proj/queries/j1");
    expect(Object.fromEntries(asked[1]!.url.searchParams)).toMatchObject({
      location: "EU",
      timeoutMs: "60000",
      "formatOptions.useInt64Timestamp": "true",
    });
    expect(await source.close()).toEqual({});
  });

  test("goes on past 100,000 rows", async () => {
    const pages = Array.from({ length: 11 }, (_, at) => ({
      text: pageText(rowsOf(at * 10_000, 10_000), { total: 110_000, ...(at < 10 ? { token: `p${at}` } : {}) }),
    }));
    const { source } = await opened(pages);
    expect(source.rowCount).toBe(110_000);
    const { rows } = await allOf(source);
    expect(rows).toHaveLength(110_000);
    expect(rows.at(-1)).toEqual(["109999", ""]);
  });

  test("asks for as many rows as take 4 MiB at what the last page weighed, 100,000 at most and one at least", async () => {
    const heavy = pageText(rowsOf(0, 4, "x".repeat(2 * MIB)), { token: "a" });
    const light = pageText(rowsOf(4, 1_000, "y".repeat(960)), { token: "b" });
    const tiny = pageText(rowsOf(0, 1_000), { token: "c" });
    const none = pageText([], { token: "d" });
    const huge = pageText(rowsOf(0, 1, "x".repeat(5 * MIB)), { token: "e" });
    const { source, asked } = await opened([heavy, light, tiny, none, huge, pageText([])].map((text) => ({ text })));
    await allOf(source);
    const wanted = (text: string, rows: number) => String(Math.ceil((4 * MIB * rows) / text.length));
    expect(asked.map(({ url }) => url.searchParams.get("maxResults"))).toEqual([
      null,
      wanted(heavy, 4),
      wanted(light, 1_000),
      "100000",
      "10000",
      "1",
    ]);
    expect(wanted(heavy, 4)).toBe("2");
  });

  test("whose job is still running is waited for, and what the first answer did not say the page says", async () => {
    const running = JSON.stringify({ jobComplete: false, jobReference: { jobId: "j1", location: "EU" } });
    const { source, answer, asked, cancelled } = await opened([
      { text: running },
      { text: running },
      { text: pageText(rowsOf(1, 1), { total: 1 }) },
    ]);
    expect(answer.warnings).toEqual([BILLED]);
    expect((await allOf(source)).rows).toEqual(valuesOf(1, 1));
    expect(asked.map(({ url }) => url.searchParams.get("pageToken"))).toEqual([null, null, null]);
    expect(cancelled).toEqual([]);
  });

  test("asks for a page again whose job is said to run again", async () => {
    const { source, asked } = await opened([
      { text: pageText(rowsOf(1, 1), { token: "p2" }) },
      { text: JSON.stringify({ jobComplete: false }) },
      { text: pageText(rowsOf(2, 1)) },
    ]);
    expect((await allOf(source)).rows).toEqual(valuesOf(1, 2));
    expect(asked.map(({ url }) => url.searchParams.get("pageToken"))).toEqual([null, "p2", "p2"]);
  });

  test("whose number of rows is not said states none", async () => {
    const { source } = await opened([{ text: pageText(rowsOf(1, 1), { token: "p2" }) }, { text: pageText([]) }]);
    expect(source.rowCount).toBeUndefined();
    expect(source.runsWhole).toBeUndefined();
    expect((await allOf(source)).rows).toEqual(valuesOf(1, 1));
  });
});

describe("a page that waits", () => {
  test("becomes rows a slice of 64 KiB at a time", async () => {
    const { source } = await opened([{ text: pageText(rowsOf(0, 500, "x".repeat(1_000)), { token: "p2" }) }]);
    const { rows } = await source.next(LIMIT);
    expect(rows.length).toBeGreaterThan(55);
    expect(rows.length).toBeLessThan(65);
  });

  test("is read from its connection at once and once, though its rows are not asked for", async () => {
    const text = pageText(rowsOf(0, 23, "x".repeat(MIB / 2)), { token: "p2" });
    const { source, asked } = await opened([{ text }]);
    expect(asked[0]?.taken).toBe(text.length);
    for (let rows = 0; rows < 23;) {
      // oxlint-disable-next-line no-await-in-loop -- each pull answers the rows after the one before.
      rows += (await source.next(LIMIT)).rows.length;
    }
    await source.close();
    expect(asked).toHaveLength(1);
  });

  test("of more than 12 MiB is asked for again once its large row was given room, and holds nothing till then", async () => {
    const text = pageText([...rowsOf(0, 3), wireRow(3, "x".repeat(20 * MIB)), wireRow(4, "after")], { total: 5 });
    const { source, answer, asked } = await opened([{ text }, { text }]);
    // Read to its end once: what it billed stands behind the row, and is said with the answer.
    expect(asked[0]!.taken).toBe(text.length);
    expect(answer.warnings).toEqual([BILLED]);
    expect(source.rowCount).toBe(5);
    expect((await source.next(LIMIT)).rows).toEqual(valuesOf(0, 3));
    expect(await source.next(LIMIT)).toMatchObject({ rows: [], done: false, nextRowBytes: PAGE_MAX_BYTES });
    expect(asked).toHaveLength(1);
    const { rows, announced } = await allOf(source);
    expect(rows.map(([id, value]) => [id, String(value).length])).toEqual([
      ["3", 20 * MIB],
      ["4", 5],
    ]);
    expect(announced).toEqual([]);
    expect(asked).toHaveLength(2);
    expect(asked[1]).toMatchObject({ method: "GET", isClosed: false });
    expect(asked[1]?.url.pathname).toEndWith("/projects/my-proj/queries/j1");
    expect(Object.fromEntries(asked[1]!.url.searchParams)).toEqual({
      prettyPrint: "false",
      maxResults: "10000",
      timeoutMs: "60000",
      "formatOptions.useInt64Timestamp": "true",
      location: "EU",
    });
    expect(await source.close()).toEqual({});
  });

  test("of more than 12 MiB after the first is ended there, and asked for again by its token", async () => {
    const large = pageText([wireRow(1), wireRow(2, "x".repeat(20 * MIB))], { token: "p3" });
    const { source, asked } = await opened([
      { text: pageText(rowsOf(0, 1), { token: "p2", total: 4 }) },
      { text: large },
      { text: large },
      { text: pageText(rowsOf(3, 1)) },
    ]);
    const { rows, announced } = await allOf(source);
    expect(rows.map(([id]) => id)).toEqual(["0", "1", "2", "3"]);
    expect(announced).toEqual([{ after: 2, bytes: PAGE_MAX_BYTES }]);
    expect(asked[1]!.taken).toBeLessThan(12 * MIB + 50_000);
    expect(asked[1]!.isClosed).toBe(true);
    expect(asked.map(({ url }) => url.searchParams.get("pageToken"))).toEqual([null, "p2", "p2", "p3"]);
    expect(asked[2]!.url.href).toBe(asked[1]!.url.href);
  });

  test("of many rows past 12 MiB is asked for again after each 12 MiB, and gives every row once", async () => {
    const text = pageText(rowsOf(0, 60, "x".repeat(500_000)), { total: 60 });
    const { source, asked } = await opened([{ text }, { text }, { text }]);
    const { rows, announced } = await allOf(source);
    expect(rows).toEqual(valuesOf(0, 60, "x".repeat(500_000)));
    expect(announced).toEqual([]);
    expect(asked).toHaveLength(3);
    expect(asked[1]!.isClosed).toBe(true);
  });

  test("of several large rows past 12 MiB gives each once, wherever the page is cut", async () => {
    const sizes = [9 * MIB, 5 * MIB, 700_000, 14 * MIB, 1, 2 * MIB, 11 * MIB, 3];
    const text = pageText(sizes.map((size, id) => wireRow(id, "x".repeat(size))));
    const { source } = await opened(Array.from({ length: 12 }, () => ({ text })));
    const { rows, announced } = await allOf(source);
    expect(rows.map(([id, value]) => [Number(id), String(value).length])).toEqual(sizes.map((size, id) => [id, size]));
    expect(new Set(announced.map(({ after }) => after)).size).toBe(announced.length);
  });

  test("skips in the next page the rows it had answered, where it comes shorter the second time", async () => {
    const large = wireRow(4, "x".repeat(13 * MIB));
    const { source } = await opened([
      { text: pageText([...rowsOf(0, 4), large], { total: 5 }) },
      { text: pageText(rowsOf(0, 2), { token: "p2" }) },
      { text: pageText([...rowsOf(2, 2), large]) },
      { text: pageText([...rowsOf(2, 2), large]) },
    ]);
    expect((await allOf(source)).rows.map(([id]) => id)).toEqual(["0", "1", "2", "3", "4"]);
  });

  test("skips them also where that next page is cut before it reaches them", async () => {
    const [third, fourth] = [3, 4].map((id) => wireRow(id, "x".repeat(13 * MIB)));
    const whole = pageText([...rowsOf(0, 3), third!, fourth!], { total: 5 });
    const rest = pageText([...rowsOf(2, 1), third!, fourth!]);
    const { source } = await opened(
      [whole, whole, pageText(rowsOf(0, 2), { token: "p2" }), rest, rest].map((text) => ({ text })),
    );
    expect((await allOf(source)).rows.map(([id]) => id)).toEqual(["0", "1", "2", "3", "4"]);
  });

  test("is asked for again once, where a small row was cut behind large ones, or a row of many values", async () => {
    const fields = [{ name: "a", type: "STRING", mode: "REPEATED" }];
    const items = `{"f":[{"v":[${`{"v":"${"x".repeat(100)}"},`.repeat(130_000)}{"v":"1"}]}]}`;
    const sized = [6 * MIB, 6 * MIB - 100_000, 500_000, 1].map((size, id) => wireRow(id, "x".repeat(size)));
    for (const [text, rows, after] of [
      [pageText(sized), 4, [0, 1]],
      [pageText([items], { before: { schema: { fields } } }), 1, [0]],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one result after the other.
      const { source, asked } = await opened([{ text }, { text }]);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const read = await allOf(source);
      expect(read.rows).toHaveLength(rows);
      expect(read.announced.map((said) => said.after)).toEqual([...after]);
      expect(read.announced[0]!.bytes >= PAGE_MAX_BYTES).toBe(rows === 1);
      expect(asked).toHaveLength(2);
    }
  });

  test("holds no connection: eight large rows wait while a statement is answered and a result read to its end", async () => {
    const large = { text: pageText(rowsOf(0, 1, "x".repeat(30 * MIB)), { total: 1 }), part: MIB };
    const session = await sessionOver([
      { text: pageText(rowsOf(0, 1), { token: "p2", total: 2 }) },
      ...Array.from({ length: 8 }, () => large),
      { text: pageText(rowsOf(7, 1)) },
      { text: pageText(rowsOf(1, 1)) },
      large,
    ]);
    const sourceOf = async () => (await session.execute()).results[0] as ResultSource;
    const read = await sourceOf();
    await read.next(LIMIT);
    const waiting: ResultSource[] = [];
    for (let at = 0; at < 8; at += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, as the script answers them.
      const source = await sourceOf();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await source.next(LIMIT)).nextRowBytes).toBe(PAGE_MAX_BYTES);
      waiting.push(source);
    }
    expect(session.open()).toBe(0);
    expect((await allOf(await sourceOf())).rows).toEqual(valuesOf(7, 1));
    expect((await allOf(read)).rows).toEqual(valuesOf(1, 1));
    expect((await allOf(waiting[0]!)).rows).toHaveLength(1);
    expect(session.open()).toBe(0);
  });

  test("has a time of its own when it is asked for again", async () => {
    const text = pageText(rowsOf(0, 1, "x".repeat(13 * MIB)));
    const { source, asked } = await opened([{ text }, { text }]);
    await source.next(LIMIT);
    await source.next(LIMIT);
    expect(asked[1]!.signal).not.toBe(asked[0]!.signal);
  });

  test("is let go of as the result closes", async () => {
    const { source, asked } = await opened([{ text: pageText(rowsOf(0, 1, "x".repeat(20 * MIB))) }]);
    expect(await source.close()).toEqual({});
    expect(asked).toHaveLength(1);
  });

  test("may say its columns, its job and its token behind a large row", async () => {
    const {
      schema,
      jobReference,
      rows: _,
      pageToken,
      ...rest
    } = JSON.parse(pageText([], { token: "p2", total: 3 })) as Record<string, unknown>;
    const rows = JSON.parse(`[${wireRow(1, "x".repeat(13 * MIB))},${wireRow(2)}]`) as unknown;
    const text = JSON.stringify({ ...rest, rows, schema, pageToken, jobReference });
    const { source, answer } = await opened([{ text }, { text }, { text: pageText(rowsOf(3, 1)) }]);
    expect(source.columns.map(({ name }) => name)).toEqual(["id", "t"]);
    expect(answer.warnings).toEqual([BILLED]);
    expect((await allOf(source)).rows.map(([id]) => id)).toEqual(["1", "2", "3"]);
  });

  test("with more than 12 MiB beside its rows is refused", async () => {
    const text = pageText([], { before: { more: "x".repeat(13 * MIB) } });
    const { execute, asked } = await sessionOver([{ text }]);
    expect(await failureOf(execute())).toMatchObject({ message: expect.stringContaining("beside the rows") });
    expect(asked[0]?.isClosed).toBe(true);
  });
});

describe("a large row", () => {
  test("is announced with at most what is left of its page, once, and the rows around it are not", async () => {
    const rows = [...rowsOf(0, 2, "a".repeat(700_000)), ...rowsOf(2, 2, "b".repeat(2 * MIB)), ...rowsOf(4, 1)];
    const text = pageText(rows, { token: "p2" });
    const { source } = await opened([{ text }, { text: pageText(rowsOf(5, 1)) }]);
    const read = await allOf(source);
    expect(read.rows.map(([id, value]) => [id, String(value).length])).toEqual([
      ["0", 700_000],
      ["1", 700_000],
      ["2", 2 * MIB],
      ["3", 2 * MIB],
      ["4", 0],
      ["5", 0],
    ]);
    expect(read.announced.map(({ after }) => after)).toEqual([2, 3]);
    expect(read.announced[0]!.bytes).toBeGreaterThan(4 * MIB);
    expect(read.announced[0]!.bytes).toBeLessThan(4 * MIB + 70_000);
    expect(read.announced[1]!.bytes).toBeLessThan(2 * MIB + 70_000);
  });

  test("of exactly 1 MiB is announced", async () => {
    const frame = wireRow(1).length;
    const { source } = await opened([{ text: pageText([wireRow(1, "x".repeat(MIB - frame))], { token: "p" }) }]);
    expect((await source.next(LIMIT)).nextRowBytes).toBeGreaterThanOrEqual(MIB);
  });

  test("is answered without a word to a host that does not make room", async () => {
    const { source } = await opened([{ text: pageText(rowsOf(1, 1, "x".repeat(2 * MIB)), { token: "p" }) }]);
    const { readsNextRowBytes: _, ...limit } = LIMIT;
    expect((await source.next(limit)).rows).toHaveLength(1);
  });

  test("of up to 32 MiB as sent is read, and a larger one refused with what to select", async () => {
    const twice = (text: string) => [{ text }, { text }];
    const filled = (bytes: number) => pageText([wireRow(1, "x".repeat(bytes - wireRow(1).length))]);
    const { source } = await opened(twice(filled(PAGE_MAX_BYTES)));
    expect((await allOf(source)).rows).toHaveLength(1);
    const { source: larger } = await opened(twice(filled(PAGE_MAX_BYTES + 200_000)));
    const failure = await failureOfRows(larger);
    expect((failure as Error).message).toBe(
      "One row of the result is larger than 32 MiB as BigQuery sends it, the most that is read of one. Select fewer or shorter columns, a part of a long value with SUBSTR, or a part of an array with UNNEST.",
    );
    expect(failure).toMatchObject({ cause: { kind: "byte-budget-refusal" } });
    const endless = { text: filled(60 * MIB), part: MIB };
    const { source: longer, asked } = await opened([endless, endless]);
    expect(await failureOfRows(longer)).toEqual(failure);
    expect(asked[1]!.taken).toBeLessThan(35 * MIB);
    expect(asked[1]?.isClosed).toBe(true);
  });

  test("may hold 1,000,000 values, arrays and records, and no more", async () => {
    const fields = [{ name: "a", type: "STRING", mode: "REPEATED" }];
    // The list of rows, the row, its list of cells, its cell and the array stand around the items.
    const listing = (items: number) =>
      pageText([`{"f":[{"v":[${'{"v":"1"},'.repeat(items - 1)}{"v":"1"}]}]}`], { before: { schema: { fields } } });
    const { source } = await opened([{ text: listing(999_995) }]);
    expect((await allOf(source)).rows[0]![0]).toHaveLength(999_995);
    const { source: more } = await opened([{ text: listing(999_996) }]);
    expect(await failureOfRows(more)).toMatchObject({ message: expect.stringContaining("TO_JSON_STRING") });
  });
});

describe("how a result ends", () => {
  const refused = JSON.stringify({ error: { message: "Page token expired", errors: [{ reason: "invalid" }] } });

  test("of a refusal at most 1 MiB is read", async () => {
    const refusal = (bytes: number) => ({ status: 400, text: refused.padEnd(bytes) });
    const { execute } = await sessionOver([refusal(MIB), refusal(MIB + 1)]);
    expect(await failureOf(execute())).toMatchObject({ message: "Page token expired" });
    expect(await failureOf(execute())).toMatchObject({ message: "more than 1048576 bytes" });
  });

  test("fewer rows than BigQuery counted are a failure that says how many came, and more are all answered", async () => {
    for (const script of [
      [{ text: pageText(rowsOf(1, 1), { total: 1_002 }) }],
      [{ text: pageText(rowsOf(1, 1), { token: "p2", total: 1_002 }) }, { text: pageText([]) }],
      [{ text: pageText(rowsOf(1, 1), { token: "", total: 1_002 }) }],
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one result after the other.
      const { execute } = await sessionOver(script);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const failure = await failureOf(execute().then(({ results }) => allOf(results[0] as ResultSource)));
      expect(failure).toMatchObject({
        message: "BigQuery sent 1 of the result's 1,002 rows, so the result is not whole.",
        cause: { kind: "connection" },
      });
    }
    const { source } = await opened([
      { text: pageText(rowsOf(1, 1), { token: "p2", total: 1 }) },
      { text: pageText(rowsOf(2, 1)) },
    ]);
    expect((await allOf(source)).rows).toEqual(valuesOf(1, 2));
  });

  test("an empty token names no page", async () => {
    const { source, asked } = await opened([
      { text: pageText(rowsOf(1, 1), { token: "p2" }) },
      { text: pageText(rowsOf(2, 1), { token: "" }) },
    ]);
    expect((await allOf(source)).rows).toEqual(valuesOf(1, 2));
    expect(asked).toHaveLength(2);
  });

  test("a later page that is an error with status 200, or says nothing of a page, is a failure", async () => {
    for (const [text, message] of [
      [refused, "Page token expired"],
      ["{}", "is not the JSON object of a result"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one result after the other.
      const { source } = await opened([{ text: pageText(rowsOf(1, 1), { token: "p2" }) }, { text }]);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await failureOfRows(source)).toMatchObject({ message: expect.stringContaining(message) });
    }
  });

  test("more rows than came, or a job that still runs, without the job's name are a failure", async () => {
    const before = { jobReference: undefined };
    for (const text of [
      pageText(rowsOf(1, 1), { token: "p2", before }),
      pageText(rowsOf(1, 1, "x".repeat(13 * MIB)), { before }),
      JSON.stringify({ jobComplete: false }),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one statement after the other.
      const { execute } = await sessionOver([{ text }]);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await failureOf(execute())).toMatchObject({ message: expect.stringContaining("named no job") });
    }
  });

  test("what only a later page says of the bytes is said with the end", async () => {
    const after = { totalBytesProcessed: undefined, totalBytesBilled: undefined };
    const { source, answer } = await opened([
      { text: pageText(rowsOf(1, 1), { token: "p2", after }) },
      { text: pageText(rowsOf(2, 1)) },
    ]);
    expect(answer.warnings).toEqual([]);
    await allOf(source);
    expect(await source.close()).toEqual({ warnings: [BILLED] });
  });

  test("a page BigQuery refuses fails in its words, and every read after it with the same", async () => {
    const { source, asked, cancelled } = await opened([
      { text: pageText(rowsOf(1, 1), { token: "p2" }) },
      { text: refused, status: 400 },
    ]);
    expect((await source.next(LIMIT)).rows).toEqual(valuesOf(1, 1));
    const failure = await failureOf(source.next(LIMIT));
    expect(failure).toMatchObject({ message: "Page token expired", cause: { kind: "query" } });
    expect((await failureOf(source.next(LIMIT))) as Error).toMatchObject({ message: "Page token expired" });
    await source.close();
    expect(asked).toHaveLength(2);
    expect(asked[1]?.isClosed).toBe(true);
    // The job is complete, so there is nothing to cancel.
    expect(cancelled).toEqual([]);
  });

  test("a page that breaks off, or is no JSON, is a failure and never the end", async () => {
    const broken = new BigQueryTransportFailure("network", "The connection broke", true);
    const cut = pageText(rowsOf(2, 3)).slice(0, -80);
    for (const [answer, message] of [
      [{ text: cut, breaks: broken }, "The connection broke"],
      [{ text: cut }, "is not the JSON object of a result"],
      [{ text: "<html>" }, "is not the JSON object of a result"],
      [{ text: "[]" }, "is not the JSON object of a result"],
      [{ text: pageText(['{"f":[}']) }, "is not the JSON object of a result"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one result after the other.
      const { source } = await opened([{ text: pageText(rowsOf(1, 1), { token: "p2" }) }, answer]);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await failureOfRows(source)).toMatchObject({ message: expect.stringContaining(message) });
    }
  });

  test("an answer to the statement that is no JSON is a failure", async () => {
    const { execute } = await sessionOver([{ text: "<html>" }]);
    expect(await failureOf(execute())).toMatchObject({
      message: "BigQuery's answer is not the JSON object of a result, so the result was not read.",
    });
  });

  test("a close, an abort or a session's close while rows wait sends nothing, and cancels no complete job", async () => {
    const first = { text: pageText(rowsOf(1, 2), { token: "p2" }) };
    const closed = await opened([first]);
    await closed.source.next({ ...LIMIT, maxRows: 1 });
    await closed.source.close();
    expect([closed.asked.length, closed.cancelled]).toEqual([1, []]);

    const over = await opened([first]);
    await over.source.next(LIMIT);
    await over.view.disconnect();
    expect(await failureOf(over.source.next(LIMIT))).toMatchObject({ message: "The BigQuery connection is closed" });
    await over.source.close();
    expect([over.asked.length, over.cancelled]).toEqual([1, []]);

    const controller = new AbortController();
    const stopped = await opened([first], controller.signal);
    await stopped.source.next(LIMIT);
    controller.abort();
    expect(await failureOf(stopped.source.next(LIMIT))).toMatchObject({ message: "The statement was cancelled" });
    expect([stopped.asked.length, stopped.cancelled]).toEqual([1, []]);
  });

  test("a close ends the request for a page that is on its way, and the pull that waits for it", async () => {
    const reached = Promise.withResolvers<void>();
    const { source, asked } = await opened([
      { text: pageText(rowsOf(1, 1), { token: "p2" }) },
      { text: "{", never: true, asked: reached.resolve },
    ]);
    await source.next(LIMIT);
    const pull = failureOf(source.next(LIMIT));
    await reached.promise;
    await source.close();
    expect(await pull).toMatchObject({ message: expect.stringContaining("was cancelled") });
    expect(asked[1]?.isClosed).toBe(true);
  });

  test("a close as the last of a page comes is told the pull, and never as the end", async () => {
    let close = (): void => {};
    const { source } = await opened([
      { text: pageText(rowsOf(1, 1), { token: "p2" }) },
      { text: pageText(rowsOf(2, 1)), ended: () => close() },
    ]);
    close = () => void source.close();
    await source.next(LIMIT);
    expect(await failureOf(source.next(LIMIT))).toMatchObject({ message: "The statement was cancelled" });
  });

  test("an abort while the job runs cancels it", async () => {
    const reached = Promise.withResolvers<void>();
    const running = JSON.stringify({ jobComplete: false, jobReference: { jobId: "j1" } });
    const controller = new AbortController();
    const { execute, cancelled } = await sessionOver([
      { text: running },
      { text: "", never: true, asked: reached.resolve },
    ]);
    const run = failureOf(execute(controller.signal));
    await reached.promise;
    controller.abort();
    expect(await run).toMatchObject({ message: "The request was cancelled" });
    expect(cancelled).toEqual(["/bigquery/v2/projects/my-proj/jobs/j1/cancel"]);
  });
});
