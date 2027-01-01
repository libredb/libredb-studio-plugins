/** The first line: what it takes, what it refuses and in which words, and what is a comment and no range. */
import { describe, expect, test } from "bun:test";
import { readRangeLine } from "../../src/range-line";
import { isoNanos } from "../../src/times";

const QUERY = '{app="shop"}';
const read = (line: string) => readRangeLine(`${line}\n${QUERY}`);
const refusal = (line: string): string => (read(line) as { refusal: string }).refusal;

describe("what it takes", () => {
  test("each name alone", () => {
    expect(read("# since=6h")).toEqual({ since: 21_600_000 });
    expect(read("# limit=500")).toEqual({ limit: 500 });
    expect(read("# limit=1000000")).toEqual({ limit: 1_000_000 });
    expect(read("# direction=forward")).toEqual({ direction: "forward" });
    expect(read("# direction=backward")).toEqual({ direction: "backward" });
    expect(read("# step=1m30s")).toEqual({ step: 90_000 });
    const { from, to } = read("# from=2027-01-01T08:00:00Z to=2027-01-01T09:00+01:00") as { from: bigint; to: bigint };
    expect([isoNanos(from), isoNanos(to)]).toEqual([
      "2027-01-01T08:00:00.000000000Z",
      "2027-01-01T08:00:00.000000000Z",
    ]);
  });

  test("all that go together", () => {
    expect(read("# to=2027-01-01T08:00:00Z since=1h limit=5 direction=forward step=10s")).toEqual({
      to: BigInt("1798790400000000000"),
      since: 3_600_000,
      limit: 5,
      direction: "forward",
      step: 10_000,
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
    expect(read(`# since=${typed}`)).toEqual({ since: ms });
  });

  test.each([
    ["no blank behind the sign", "#since=6h"],
    ["a byte order mark", "\ufeff# since=6h"],
    ["blank lines in front", "\n \t\r\n# since=6h"],
    ["blanks in front of the sign", "  # since=6h"],
    ["CR LF", "# since=6h\r"],
    ["tabs and several blanks", "#\t since=6h \t"],
  ])("%s", (_what, line) => {
    expect(read(line)).toEqual({ since: 21_600_000 });
  });
});

describe("what is no range line", () => {
  test.each([
    ["no comment", QUERY],
    ["a comment in words", "# the errors of last night"],
    ["a comment with another sign in it", '# a,b is written {a="b"} here'],
    ["an empty comment", "#"],
    ["a comment that begins with one of the names", "# since the release"],
    ["a comment about another name", "# level = error"],
    ["the range in the second line", "# errors\n# since=6h"],
    ["the range behind the query", `${QUERY}\n# since=6h`],
    ["a comment of another form", "// since=6h"],
  ])("%s", (_what, line) => {
    expect(read(line)).toBeUndefined();
  });

  test("a text without a line", () => {
    expect(readRangeLine("")).toBeUndefined();
    expect(readRangeLine(" \n\t")).toBeUndefined();
  });
});

const SENT = " Nothing was sent.";
const OTHER_WORDS = `The first line holds a range and other words: write only name=value pairs in it, and the comment in the next line.${SENT}`;
const DURATION = (name: string) => `${name} takes a duration such as 90s, 6h, 1h30m or 7d, at most 3,650 days.${SENT}`;
const TIME = (name: string) => `${name} takes a time with its zone, such as 2027-01-01T08:00:00Z.${SENT}`;
const LIMIT = `limit takes a whole number from 1 to 1,000,000.${SENT}`;
const TAKES = (name: string) =>
  `The first line takes since, from, to, limit, direction and step, and not ${name}.${SENT}`;

const BLANK = (name: string) => `The first line takes no blank before =: write ${name}=value.${SENT}`;

describe("what it refuses", () => {
  test.each([
    ["# errors since=6h", OTHER_WORDS],
    ["# since=6h of errors", OTHER_WORDS],
    ["## since=6h", OTHER_WORDS],
    ["# since=6h =5", OTHER_WORDS],
    ["# since=", DURATION("since")],
    ["# since=0s", DURATION("since")],
    ["# since=6", DURATION("since")],
    ["# since=-1h", DURATION("since")],
    ["# since=6H", DURATION("since")],
    ["# since=6h30", DURATION("since")],
    ['# since="6h"', DURATION("since")],
    ["# since=3651d", DURATION("since")],
    ["# since=1.5h", DURATION("since")],
    [`# step=${"999999999w".repeat(1_000)}`, DURATION("step")],
    ["# step=0ms", DURATION("step")],
    ["# limit=0", LIMIT],
    ["# limit=1000001", LIMIT],
    ["# limit=5.5", LIMIT],
    ["# limit=1e3", LIMIT],
    ["# limit=007", LIMIT],
    ["# from=2027-01-01T08:00:00", TIME("from")],
    ["# from=2027-02-30T00:00:00Z", TIME("from")],
    ["# to=2027-01-01T00:00:00.1234567891Z", TIME("to")],
    ["# to=now", TIME("to")],
    ["# direction=up", `direction is backward, the newest line first, or forward.${SENT}`],
    ["# Since=6h", TAKES("Since")],
    ["# __proto__=1", TAKES("__proto__")],
    ["# interval=5m", TAKES("interval")],
    ["# since=6h a\u202eb=1", TAKES("a\\u202eb")],
    [`# ${"n".repeat(500)}=1`, TAKES("n".repeat(40))],
    ["# since = 6h", BLANK("since")],
    ["# since =6h", BLANK("since")],
    ["# limit\t= 5", BLANK("limit")],
    ["# step = secret-word", BLANK("step")],
    ["# limit=5 limit=5", `The first line states limit twice.${SENT}`],
    [
      "# since=6h from=2027-01-01T08:00:00Z",
      `since and from both state where the range begins: keep one of them.${SENT}`,
    ],
  ])("%s", (line, sentence) => {
    expect(refusal(line)).toBe(sentence);
  });

  test("no refusal repeats a value", () => {
    for (const name of ["since", "from", "to", "limit", "direction", "step"]) {
      expect(refusal(`# ${name}=secret-word`)).not.toContain("secret-word");
    }
  });

  test("a CARRIAGE RETURN inside the line ends no comment, as the server reads it", () => {
    expect(refusal(`# since=6h\r${QUERY}`)).toBe(DURATION("since"));
  });
});

test.each([["#"], [" "], ["\t"], ["a="], ["# a="], ["1ms"], ["\n"], ["9"]])(
  "128 KiB of %j are read at once, in every place",
  (piece) => {
    const long = piece.repeat(Math.ceil(131_072 / piece.length));
    const started = performance.now();
    for (const text of [long, `# ${long}`, `# since=${long}`, `# limit=${long}`, `# from=${long}`]) readRangeLine(text);
    expect(performance.now() - started).toBeLessThan(500);
  },
);
