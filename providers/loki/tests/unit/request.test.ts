/** The editor's text as a request: which form it is, over what range, and what is refused before anything is sent. */
import { describe, expect, test } from "bun:test";
import { isLogQuery, type LokiRequest, readRequest } from "../../src/request";
import { isoNanos } from "../../src/times";
import { KIND_CORPUS } from "../helpers/kind-corpus";

const NOW = BigInt("1798754645000000000");
const HOUR = BigInt(3_600_000_000_000);
const LINES = '{app="shop"}';
const METRIC = 'sum(rate({app="shop"}[5m]))';
const read = (text: string) => readRequest(text, NOW);
const refusal = (text: string) => (read(text) as { refusal: string }).refusal;

test("the corpus is whole", () => {
  expect(KIND_CORPUS).toHaveLength(58);
});

test.each(KIND_CORPUS.filter(([verdict]) => verdict !== "refused"))(
  "the server calls it a %s query: %j",
  (verdict, text) => {
    expect(isLogQuery(text)).toBe(verdict === "log");
  },
);

test("the text goes out as it was typed, its first line included", () => {
  const text = `\ufeff# since=6h\r\n${LINES} # end`;
  expect((read(text) as LokiRequest).query).toBe(text);
});

describe("a query of lines", () => {
  test("without a range reads the last hour, the newest first, and says that no range stands there", () => {
    expect(read(LINES)).toEqual({
      form: "lines",
      query: LINES,
      start: NOW - HOUR,
      end: NOW,
      direction: "backward",
      rangeStated: false,
    });
    expect(read(`# limit=5 direction=forward\n${LINES}`)).toMatchObject({
      limit: 5,
      direction: "forward",
      rangeStated: false,
    });
  });

  test("reads what the first line says", () => {
    expect(read(`# since=6h\n${LINES}`)).toMatchObject({ start: NOW - BigInt(6) * HOUR, end: NOW, rangeStated: true });
    const both = read(`# from=2026-12-31T08:00:00Z to=2026-12-31T09:00:00Z\n${LINES}`) as {
      start: bigint;
      end: bigint;
    };
    expect([isoNanos(both.start), isoNanos(both.end)]).toEqual([
      "2026-12-31T08:00:00.000000000Z",
      "2026-12-31T09:00:00.000000000Z",
    ]);
    const to = read(`# to=2026-12-31T09:00:00Z\n${LINES}`) as { start: bigint; end: bigint; rangeStated: boolean };
    expect([to.end - to.start, to.rangeStated]).toEqual([HOUR, true]);
  });

  test("never begins in the first ten seconds of 1970, whose times no request can name", () => {
    expect(read(`# to=1970-01-01T00:00:11Z\n${LINES}`)).toMatchObject({
      start: BigInt(10_000_000_000),
      end: BigInt(11_000_000_000),
    });
    for (const name of ["from", "to"]) {
      for (const query of [LINES, METRIC]) {
        expect(refusal(`# ${name}=1970-01-01T00:00:10Z\n${query}`)).toBe(
          `${name} takes a time after 1970-01-01T00:00:10Z. Nothing was sent.`,
        );
      }
    }
  });

  test("takes no step", () => {
    expect(refusal(`# step=5m\n${LINES}`)).toBe(
      "step is for a metric query, and this one reads lines. Nothing was sent.",
    );
  });
});

describe("a metric query", () => {
  test("is one instant without since, from and step", () => {
    expect(read(METRIC)).toEqual({ form: "instant", query: METRIC, time: NOW });
    expect(read(`# to=2026-12-31T09:00:00Z limit=3\n${METRIC}`)).toMatchObject({
      form: "instant",
      time: BigInt("1798707600000000000"),
      limit: 3,
    });
  });

  test.each([
    ["since=1m", 1_000],
    ["since=1h", 14_000],
    ["since=1d", 345_000],
    ["since=30d", 10_368_000],
    ["since=1h step=250ms", 250],
    ["step=1m", 60_000],
  ])("is read over a range with %s, a point every %i ms", (line, stepMs) => {
    expect(read(`# ${line}\n${METRIC}`)).toMatchObject({ form: "range", stepMs, end: NOW });
  });

  test("takes no direction", () => {
    expect(refusal(`# direction=forward\n${METRIC}`)).toBe(
      "direction orders lines, and this is a metric query. Nothing was sent.",
    );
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

  test.each(["", " \n\t\r\n", "# only a comment", "// a\n/* b */ # c", "\ufeff", "# since=6h", "/* a */"])(
    "for holding no query: %j",
    (text) => {
      expect(refusal(text)).toBe("There is no query to run. Nothing was sent.");
    },
  );

  test("not for a comment that never ends, which the server words", () => {
    expect(read("/* {")).toMatchObject({ form: "instant" });
  });

  test("for more bytes than the server reads", () => {
    const sized = (bytes: number) => `${LINES} # ${"\u015f".repeat((bytes - LINES.length - 3) / 2)}`;
    const even = sized(131_070 + (LINES.length % 2 === 0 ? 1 : 0));
    const most = even.padEnd(even.length + 131_071 - Buffer.byteLength(even), "#");
    expect(Buffer.byteLength(most)).toBe(131_071);
    expect(read(most)).toMatchObject({ form: "lines" });
    expect(refusal(`${most}#`)).toBe("The query is longer than 131,071 bytes, the most Loki reads. Nothing was sent.");
  });
});

test.each(["/* */", "(", "#\n", "//\n", " ", "/*", "/"])("128 KiB of %j are read at once", (piece) => {
  const started = performance.now();
  read(piece.repeat(Math.floor(131_072 / piece.length)));
  expect(performance.now() - started).toBeLessThan(200);
});
