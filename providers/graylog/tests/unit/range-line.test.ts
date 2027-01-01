/** The range line: what it takes, what it refuses and in which words, and what is a comment and no range. */
import { describe, expect, test } from "bun:test";
import { RANGE_NAMES, readRangeLine } from "../../src/range-line";

const words = (line: string) => line.split(/\s+/).filter((word) => word !== "");
const read = (line: string) => readRangeLine(words(line));
const refusal = (line: string): string => (read(line) as { refusal: string }).refusal;
const ID = "6b371bce449fd658c3ae41f6";
const OTHER = "000000000000000000000001";

test("its names, in the order a refusal tells them", () => {
  expect(RANGE_NAMES).toEqual(["since", "from", "to", "limit", "direction", "step", "streams", "groups", "metrics"]);
});

describe("what it takes", () => {
  test("each name alone", () => {
    expect(read("since=6h")).toEqual({ since: 21_600_000 });
    expect(read("limit=500")).toEqual({ limit: 500 });
    expect(read("limit=1000000")).toEqual({ limit: 1_000_000 });
    expect(read("direction=forward")).toEqual({ direction: "forward" });
    expect(read("direction=backward")).toEqual({ direction: "backward" });
    expect(read("step=90s")).toEqual({ step: { text: "90s", ms: 90_000 } });
    expect(read(`streams=${ID},${OTHER}`)).toEqual({ streams: [ID, OTHER] });
    expect(read("groups=source,a-b@c,__proto__")).toEqual({ groups: ["source", "a-b@c", "__proto__"] });
    expect(read("metrics=count,percentile:took_ms:95")).toEqual({
      metrics: [
        { text: "count", type: "count" },
        { text: "percentile:took_ms:95", type: "percentile", field: "took_ms", percentile: 95 },
      ],
    });
    expect(read("from=2027-01-01T08:00:00Z to=2027-01-01T09:00:00.25+01:00")).toEqual({
      from: 1798790400000,
      to: 1798790400250,
    });
  });

  test("all that go together", () => {
    expect(read("to=2027-01-01T08:00:00Z since=1h limit=5 step=10s groups=source metrics=max:a")).toEqual({
      to: 1798790400000,
      since: 3_600_000,
      limit: 5,
      step: { text: "10s", ms: 10_000 },
      groups: ["source"],
      metrics: [{ text: "max:a", type: "max", field: "a" }],
    });
  });

  test.each([
    ["90s", 90_000],
    ["1h30m", 5_400_000],
    ["7d", 604_800_000],
    ["2w", 1_209_600_000],
    ["250ms", 250],
    ["1m250ms", 60_250],
    ["3650d", 315_360_000_000],
  ])("the duration %s", (typed, ms) => {
    expect(read(`since=${typed}`)).toEqual({ since: ms });
  });

  test.each([
    ["1s", 1_000],
    ["5m", 300_000],
    ["99999h", 359_996_400_000],
    ["1d", 86_400_000],
    ["2w", 1_209_600_000],
  ])("the step %s", (text, ms) => {
    expect(read(`step=${text}`)).toEqual({ step: { text, ms } });
  });
});

describe("what is no range line", () => {
  test.each([
    ["no word", ""],
    ["a comment in words", "the errors of last night"],
    ["a comment with another sign in it", 'a,b is written {a="b"} here'],
    ["a comment that begins with one of the names", "since the release"],
    ["a comment about another name", "level = error"],
  ])("%s", (_what, line) => {
    expect(read(line)).toBeUndefined();
  });
});

const SENT = " Nothing was sent.";
const OTHER_WORDS = `The first line holds a range and other words: write only name=value pairs in it, and the comment in the next line.${SENT}`;
const DURATION = (name: string) => `${name} takes a duration such as 90s, 6h, 1h30m or 7d, at most 3,650 days.${SENT}`;
const TIME = (name: string) => `${name} takes a time with its zone, such as 2027-01-01T08:00:00Z.${SENT}`;
const DIGITS = `Graylog keeps whole milliseconds: write at most three digits behind the second.${SENT}`;
const LIMIT = `limit takes a whole number from 1 to 1,000,000.${SENT}`;
const STEP = `step takes a whole number up to 99,999 and one unit, s, m, h, d or w, such as 30s, 5m, 1h or 1d.${SENT}`;
const STREAMS = `streams takes up to 50 ids of streams with commas between them, each of 24 signs from 0 to 9 and a to f: click a stream to see its id.${SENT}`;
const GROUPS = `groups takes up to 10 names of fields with commas between them, such as source,level, each of at most 200 signs without : or =.${SENT}`;
const METRICS = `metrics takes up to 20 figures with commas between them, such as count,avg:took_ms,percentile:took_ms:95, of count, card, min, max, avg, sum, sumofsquares, stddev, variance, percentile, latest; a percentile is from 0 to 100.${SENT}`;
const TAKES = (name: string) =>
  `The first line takes since, from, to, limit, direction, step, streams, groups and metrics, and not ${name}.${SENT}`;
const BLANK = (name: string) => `The first line takes no blank before =: write ${name}=value.${SENT}`;
const numbered = (count: number, of: (at: number) => string) => Array.from({ length: count }, (_, at) => of(at)).join();

describe("what it refuses", () => {
  test.each([
    ["errors since=6h", OTHER_WORDS],
    ["since=6h of errors", OTHER_WORDS],
    ["# since=6h", OTHER_WORDS],
    ["since=6h =5", OTHER_WORDS],
    ["since=", DURATION("since")],
    ["since=0s", DURATION("since")],
    ["since=6", DURATION("since")],
    ["since=-1h", DURATION("since")],
    ["since=6H", DURATION("since")],
    ["since=6h30", DURATION("since")],
    ['since="6h"', DURATION("since")],
    ["since=3651d", DURATION("since")],
    ["since=1.5h", DURATION("since")],
    ["step=1h30m", STEP],
    ["step=500ms", STEP],
    ["step=0s", STEP],
    ["step=100000s", STEP],
    ["step=05m", STEP],
    ["step=1M", STEP],
    ["limit=0", LIMIT],
    ["limit=1000001", LIMIT],
    ["limit=5.5", LIMIT],
    ["limit=1e3", LIMIT],
    ["limit=007", LIMIT],
    ["from=2027-01-01T08:00:00", TIME("from")],
    ["from=2027-02-30T00:00:00Z", TIME("from")],
    ["to=now", TIME("to")],
    ["from=2027-01-01T00:00:00.1234Z", DIGITS],
    ["to=2027-01-01T00:00:00.123456789Z", DIGITS],
    ["direction=up", `direction is backward, the newest message first, or forward.${SENT}`],
    ["streams=", STREAMS],
    ["streams=Shop", STREAMS],
    [`streams=${ID},`, STREAMS],
    [`streams=${ID.toUpperCase()}`, STREAMS],
    [`streams=${numbered(51, (at) => at.toString(16).padStart(24, "0"))}`, STREAMS],
    [`streams=${ID},${ID}`, `streams names one twice: write each once.${SENT}`],
    ["groups=", GROUPS],
    ["groups=a,,b", GROUPS],
    ["groups=a:b", GROUPS],
    [`groups=${"a".repeat(201)}`, GROUPS],
    [`groups=${numbered(11, (at) => `f${at}`)}`, GROUPS],
    ["groups=a,b,a", `groups names one twice: write each once.${SENT}`],
    ["metrics=", METRICS],
    ["metrics=avg", METRICS],
    ["metrics=median:a", METRICS],
    ["metrics=percentile:a:101", METRICS],
    [`metrics=${numbered(21, (at) => `max:f${at}`)}`, METRICS],
    ["metrics=count,count", `metrics names one twice: write each once.${SENT}`],
    ["Since=6h", TAKES("Since")],
    ["__proto__=1", TAKES("__proto__")],
    ["interval=5m", TAKES("interval")],
    ["since=6h a\u202eb=1", TAKES("a\\u202eb")],
    [`${"n".repeat(500)}=1`, TAKES("n".repeat(40))],
    ["since = 6h", BLANK("since")],
    ["since =6h", BLANK("since")],
    ["step = secret-word", BLANK("step")],
    ["limit=5 limit=5", `The first line states limit twice.${SENT}`],
    [
      "since=6h from=2027-01-01T08:00:00Z",
      `since and from both state where the range begins: keep one of them.${SENT}`,
    ],
  ])("%s", (line, sentence) => {
    expect(refusal(line)).toBe(sentence);
  });

  test("the most of each list is taken", () => {
    expect(read(`streams=${numbered(50, (at) => at.toString(16).padStart(24, "0"))}`)).not.toHaveProperty("refusal");
    expect(read(`groups=${numbered(10, (at) => `f${at}`)}`)).not.toHaveProperty("refusal");
    expect(read(`metrics=${numbered(20, (at) => `max:f${at}`)}`)).not.toHaveProperty("refusal");
  });

  test("no refusal repeats a value", () => {
    for (const name of RANGE_NAMES.filter((each) => each !== "groups")) {
      expect(refusal(`${name}=secret-word`)).not.toContain("secret-word");
    }
    expect(refusal("groups=secret:word")).not.toContain("secret");
  });
});

test.each([["="], ["a="], ["1ms"], ["9"], ["a,"], ["a:"]])(
  "128 KiB of %j are read at once, in every place",
  (piece) => {
    const long = piece.repeat(Math.ceil(131_072 / piece.length));
    const started = performance.now();
    for (const name of ["", ...RANGE_NAMES.map((each) => `${each}=`)]) readRangeLine([`${name}${long}`]);
    expect(performance.now() - started).toBeLessThan(500);
  },
);
