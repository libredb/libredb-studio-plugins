/** The editor's text as a request: which kind it is, over what range, and what is refused before anything is sent. */
import { describe, expect, test } from "bun:test";
import { type GraylogRequest, readRequest } from "../../src/request";

const NOW = 1798754645000;
const HOUR = 3_600_000;
const ID = "6b371bce449fd658c3ae41f6";
const read = (text: string) => readRequest(text, NOW);
const refusal = (text: string) => (read(text) as { refusal: string }).refusal;
const queryOf = (text: string) => (read(text) as GraylogRequest).query;
const COUNT = { text: "count", type: "count" };

describe("the lines at the top that begin with #", () => {
  test.each([
    ["a range line", "# since=6h\nlevel:3", "level:3", true],
    ["a range line and a comment", "# since=6h\n# the errors\nlevel:3", "level:3", true],
    ["a comment alone", "# the errors of last night\nlevel:3", "level:3", false],
    ["blank lines around them", "\n \t\r\n# since=6h\r\n\n  # more\n\nlevel:3\n", "level:3", true],
    ["an empty one in front of the range", "#\n# since=6h\nlevel:3", "level:3", true],
    ["a byte order mark", "\ufeff# since=6h\nlevel:3", "level:3", true],
    ["no blank behind the sign", "#since=6h\nlevel:3", "level:3", true],
    ["none", "level:3", "level:3", false],
  ])("%s", (_what, text, query, rangeStated) => {
    expect(read(text)).toMatchObject({ query, rangeStated });
  });

  test("are taken off, and the rest goes out as it was typed", () => {
    const rest = 'source:app0  AND\r\n  "a # b"\tOR $name$ \u015f\u{1f600}';
    expect(queryOf(`# since=6h\n${rest}\n`)).toBe(rest);
  });

  test("a later one is refused, wherever it stands", () => {
    for (const text of ["level:3\n# since=6h", "# since=6h\nlevel:3\n  # the errors\nAND a", '"a\n# b"']) {
      expect(refusal(text)).toBe(
        "Graylog's language has no comment, so the line that begins with # would be searched as words. Put it at the top, or in quotes. Nothing was sent.",
      );
    }
    expect(queryOf("level:3 # not at the start")).toBe("level:3 # not at the start");
  });

  test("with a range and no query is every message", () => {
    expect(queryOf("# since=6h")).toBe("*");
    expect(queryOf("# since=6h\n\n")).toBe("*");
  });

  test.each(["", " \n\t\r\n", "# only a comment", "\ufeff", "#"])("hold no query by themselves: %j", (text) => {
    expect(refusal(text)).toBe("There is no query to run. Nothing was sent.");
  });
});

describe("messages", () => {
  test("without a range are of the last hour, the newest first, and that no range stands there is known", () => {
    expect(read("level:3")).toEqual({
      form: "messages",
      query: "level:3",
      start: NOW - HOUR,
      end: NOW,
      streams: [],
      direction: "backward",
      rangeStated: false,
    });
    expect(read(`# limit=5 direction=forward streams=${ID}\n*`)).toMatchObject({
      limit: 5,
      direction: "forward",
      streams: [ID],
      rangeStated: false,
    });
  });

  test("are of what the first line says", () => {
    expect(read("# since=6h\n*")).toMatchObject({ start: NOW - 6 * HOUR, end: NOW, rangeStated: true });
    expect(read("# from=2026-12-31T08:00:00.001Z to=2026-12-31T09:00:00Z\n*")).toMatchObject({
      start: Date.UTC(2026, 11, 31, 8, 0, 0, 1),
      end: Date.UTC(2026, 11, 31, 9),
      rangeStated: true,
    });
    expect(read("# to=2026-12-31T09:00:00Z\n*")).toMatchObject({ start: Date.UTC(2026, 11, 31, 8), rangeStated: true });
  });

  test("begin no earlier than 1970", () => {
    expect(read("# to=1970-01-01T00:00:11Z\n*")).toMatchObject({ start: 0, end: 11_000 });
    expect(refusal("# to=1970-01-01T00:00:00Z\n*")).toBe("to must be after 1970-01-01T00:00:00Z. Nothing was sent.");
  });
});

describe("figures", () => {
  test("are asked for by groups or metrics, and count is what stands for none", () => {
    expect(read("# groups=source,level\n*")).toMatchObject({
      form: "groups",
      groups: ["source", "level"],
      metrics: [COUNT],
    });
    expect(read("# metrics=avg:took_ms limit=3\n*")).toMatchObject({
      form: "groups",
      groups: [],
      metrics: [{ text: "avg:took_ms", type: "avg", field: "took_ms" }],
      limit: 3,
    });
  });

  test("by step are over time, which counts the steps the range can touch", () => {
    expect(read("# step=5m\n*")).toMatchObject({ form: "steps", groups: [], metrics: [COUNT], step: "5m", steps: 13 });
    expect(read("# since=12d step=1d groups=app\n*")).toMatchObject({ step: "1d", steps: 13, groups: ["app"] });
  });

  test("take no direction", () => {
    for (const line of ["groups=a", "metrics=count", "step=5m"]) {
      expect(refusal(`# direction=forward ${line}\n*`)).toBe(
        "direction orders messages, and this asks for figures. Nothing was sent.",
      );
    }
  });

  test("take no more than 10,000 steps", () => {
    expect(read("# since=10000s step=1s\n*")).toMatchObject({ form: "steps", steps: 10_001 });
    expect(refusal("# since=10001s step=1s\n*")).toBe(
      "step makes more than 10,000 rows in this range: write a longer one. Nothing was sent.",
    );
  });
});

describe("a text that is refused", () => {
  test("by its range", () => {
    expect(refusal("# since=x\n*")).toStartWith("since takes a duration");
    for (const times of [
      "from=2026-12-31T09:00:00Z to=2026-12-31T08:00:00Z",
      "from=2026-12-31T09:00:00Z to=2026-12-31T09:00:00Z",
      "from=2100-01-01T00:00:00Z",
    ]) {
      expect(refusal(`# ${times}\n*`)).toBe("from must be before to. Nothing was sent.");
    }
  });

  test("for its length, which the lines at the top do not count in", () => {
    const most = `${"\u015f".repeat(8_191)}ab`;
    expect(Buffer.byteLength(most)).toBe(16_384);
    expect(queryOf(`# ${"comment ".repeat(4_000)}\n${most}`)).toBe(most);
    expect(refusal(`${most}c`)).toBe("The query is longer than 16,384 bytes. Nothing was sent.");
  });
});

test.each(["#", "#\n", "# a\n", " ", "\n", "\t\r\n", "a\n#"])("1 MiB of %j are read at once", (piece) => {
  const started = performance.now();
  read(piece.repeat(Math.floor(1_048_576 / piece.length)));
  expect(performance.now() - started).toBeLessThan(1_500);
});
