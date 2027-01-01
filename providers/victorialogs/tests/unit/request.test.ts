/** The editor's text as a request: which form it is, over what range, and what is refused before anything is sent. */
import { describe, expect, test } from "bun:test";
import { type LogRequest, readRequest } from "../../src/request";
import { isoNanos } from "../../src/times";

const NOW = BigInt("1798754645000000000");
const HOUR = BigInt(3_600_000_000_000);
const LINES = '{app="shop"} error';
const ROWS = `${LINES} | stats by (level) count()`;
const LAST_HOUR = { start: NOW - HOUR, end: NOW };
const read = (text: string) => readRequest(text, NOW);
const refusal = (text: string) => (read(text) as { refusal: string }).refusal;

test("the text goes out as it was typed, its first line included", () => {
  const text = `\ufeff# since=6h\r\n${LINES} # end`;
  expect((read(text) as LogRequest).query).toBe(text);
});

describe("a query of lines", () => {
  test("without a range reads the last hour, the newest first, and says that no range stands there", () => {
    expect(read(LINES)).toEqual({
      form: "lines",
      query: LINES,
      now: NOW,
      range: LAST_HOUR,
      rangeStated: false,
      namesTime: false,
      allowsPartial: false,
      direction: "backward",
      holdsQuery: false,
      hasPipes: false,
    });
    expect(read(`# limit=5 direction=forward\n${LINES}`)).toMatchObject({
      limit: 5,
      direction: "forward",
      rangeStated: false,
    });
  });

  test("reads what the first line says", () => {
    expect(read(`# since=6h\n${LINES}`)).toMatchObject({
      range: { start: NOW - BigInt(6) * HOUR, end: NOW },
      rangeStated: true,
    });
    const both = read(`# from=2026-12-31T08:00:00Z to=2026-12-31T09:00:00Z\n${LINES}`) as {
      range: { start: bigint; end: bigint };
    };
    expect([isoNanos(both.range.start), isoNanos(both.range.end)]).toEqual([
      "2026-12-31T08:00:00.000000000Z",
      "2026-12-31T09:00:00.000000000Z",
    ]);
    const to = read(`# to=2026-12-31T09:00:00Z\n${LINES}`) as { range: { start: bigint; end: bigint } };
    expect(to.range.end - to.range.start).toBe(HOUR);
  });

  test("begins with 1970 at the earliest, and ends behind it", () => {
    expect(read(`# to=1970-01-01T00:00:11Z\n${LINES}`)).toMatchObject({
      range: { start: BigInt(0), end: BigInt(11_000_000_000) },
    });
    expect(read(`# from=1970-01-01T00:00:00Z\n${LINES}`)).toMatchObject({ range: { start: BigInt(0) } });
    expect(refusal(`# to=1970-01-01T00:00:00Z\n${LINES}`)).toBe(
      "to takes a time after 1970-01-01T00:00:00Z. Nothing was sent.",
    );
  });

  test("that may state a range of its own leaves it to the server, unless the first line states one", () => {
    for (const query of ["_time:1h", "_time:5m or x", '"_time"', "* | fields _time"]) {
      expect(read(query)).toMatchObject({ form: "lines", range: "own", rangeStated: false, namesTime: true });
      expect(read(`# since=1h\n${query}`)).toMatchObject({ range: LAST_HOUR, rangeStated: true, namesTime: true });
    }
    expect(read("# _time:1h\nx")).toMatchObject({ range: LAST_HOUR, namesTime: false });
  });

  test("may allow an answer of a part of the storage", () => {
    expect(read("options(allow_partial_response=true) *")).toMatchObject({ form: "lines", allowsPartial: true });
  });
});

describe("a query of rows", () => {
  test("says what makes it one, and has the same ranges", () => {
    expect(read(ROWS)).toMatchObject({ form: "rows", rowsBy: "stats", range: LAST_HOUR });
    expect(read(`# since=1h limit=7\n${ROWS}`)).toMatchObject({ range: LAST_HOUR, rangeStated: true, limit: 7 });
    expect(read(`_time:1h ${ROWS}`)).toMatchObject({ form: "rows", range: "own" });
  });

  test("has no range where its option switches every one off, and is refused with one in the first line", () => {
    const query = "options(ignore_global_time_filter=true) *";
    expect(read(query)).toMatchObject({ form: "rows", range: "none" });
    expect(refusal(`# since=1h\n${query}`)).toBe(
      "The query's option ignore_global_time_filter switches the range of the first line off: keep one. Nothing was sent.",
    );
  });

  test("takes no direction", () => {
    expect(refusal(`# direction=forward\n${ROWS}`)).toBe(
      "direction orders lines, and this query makes rows: order them with | sort by. Nothing was sent.",
    );
  });
});

describe("a table over time", () => {
  test.each([ROWS, LINES])("is what step asks for, with %s", (query) => {
    expect(read(`# step=5m since=1h\n${query}`)).toMatchObject({
      form: "steps",
      stepMs: 300_000,
      range: LAST_HOUR,
      shiftsTime: false,
    });
    expect(refusal(`# step=5m direction=forward\n${query}`)).toBe(
      "direction orders lines, and step asks for a table over time. Nothing was sent.",
    );
  });

  test("has a range whatever the query's options are", () => {
    const query = `options(ignore_global_time_filter=true) ${ROWS}`;
    expect(read(`# step=5m\n${query}`)).toMatchObject({ form: "steps", range: LAST_HOUR });
    expect(read(`# step=5m since=1h\n${query}`)).toMatchObject({ form: "steps", rangeStated: true });
  });

  test("of a query that moves its own range needs one that is stated", () => {
    const query = "options(time_offset=1h) _time:1d | count()";
    expect(refusal(`# step=5m\n${query}`)).toBe(
      "The query's option time_offset moves its own range: state the range in the first line. Nothing was sent.",
    );
    expect(read(`# step=5m since=1h\n${query}`)).toMatchObject({ form: "steps", shiftsTime: true });
  });
});

describe("a text that is refused", () => {
  test("by its range", () => {
    expect(refusal(`# since=x\n${LINES}`)).toStartWith("since takes a duration");
    for (const times of [
      "from=2026-12-31T09:00:00Z to=2026-12-31T08:00:00Z",
      "from=2026-12-31T09:00:00Z to=2026-12-31T09:00:00Z",
      "from=2100-01-01T00:00:00Z",
    ]) {
      expect(refusal(`# ${times}\n${LINES}`)).toBe("from must be before to. Nothing was sent.");
    }
  });

  test.each(["", " \n\t\r\n", "# only a comment", "# since=6h"])("for holding no query: %j", (text) => {
    expect(refusal(text)).toBe("There is no query to run. Nothing was sent.");
  });

  test("for more bytes than a query holds", () => {
    const most = `* # ${"\u015f".repeat(65_534)}`;
    expect(Buffer.byteLength(most)).toBe(131_072);
    expect(read(most)).toMatchObject({ form: "lines" });
    expect(refusal(`${most}#`)).toBe("The query is longer than 131,072 bytes. Nothing was sent.");
  });
});
