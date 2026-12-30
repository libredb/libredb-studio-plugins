/** The answer to a statement, read from its text: numerals kept, errors in both of their places, and no half answer. */
import { describe, expect, test } from "bun:test";
import { asCount, asText, Nested, Numeral, readAnswer, type ResultSet } from "../../src/answer";
import { IrisError } from "../../src/errors";

const body = (result: string, errors = "[]"): string =>
  `{"status":{"errors":${errors},"summary":""},"console":[],"result":${result}}`;

function failure(text: string): IrisError {
  try {
    readAnswer(text);
  } catch (error) {
    if (error instanceof IrisError) return error;
    throw error;
  }
  throw new Error(`read: ${text.slice(0, 200)}`);
}

function setsOf(result: string): readonly ResultSet[] {
  const answer = readAnswer(body(result));
  if ("errors" in answer) throw new Error("an error");
  return answer.sets;
}

const ONE =
  '[{"columns":[{"name":"a","type":"BIGINT"},{"name":"b","type":"VARCHAR(5)"}],"content":[[9007199254740993, "x"],[-1.50,"\\u0000\\"\\\\é\u{1F600}"]]}]';

describe("a result", () => {
  test("keeps each numeral as it is written, and reads the escapes of a text", () => {
    expect(setsOf(ONE)).toEqual([
      {
        columns: [
          { name: "a", type: "BIGINT" },
          { name: "b", type: "VARCHAR(5)" },
        ],
        rows: [
          [new Numeral("9007199254740993"), "x"],
          [new Numeral("-1.50"), '\0"\\é\u{1F600}'],
        ],
      },
    ]);
  });

  test("keeps a cell that came as an object or a list as its text", () => {
    const cell = '{"a":1.50,"b":["]","\\"}"]}';
    const [set] = setsOf(
      `[{"columns":[{"name":"a","type":"VARCHAR(9)"}],"content":[[${cell}],[[1, 2]],[null],[true]]}]`,
    );
    expect(set?.rows).toEqual([[new Nested(cell)], [new Nested("[1, 2]")], [null], [true]]);
  });

  test("may be empty, may be of no set, and may be of several", () => {
    expect(setsOf("[]")).toEqual([]);
    expect(setsOf('[{"columns":[],"content":[]},{"content":[],"columns":[],"more":{"x":[1]}}]')).toHaveLength(2);
  });

  test.each([
    ["no row of its columns' number", '[{"columns":[{"name":"a","type":"X"}],"content":[[]]}]'],
    ["a column without a type", '[{"columns":[{"name":"a"}],"content":[]}]'],
    ["no columns", '[{"content":[]}]'],
    ["no content", '[{"columns":[]}]'],
    ["another list", "[1]"],
    ["an object without a status", "{}"],
    ["an object whose status has no error", '{"status":{"errors":[]}}'],
    ["a text", '"x"'],
    ["nothing", "null"],
    ["a broken bracket", '[{"columns":[],"content":[[}]]}]'],
    ["a broken cell", '[{"columns":[{"name":"a","type":"X"}],"content":[[nope]]}]'],
  ])("is refused with %s", (_, result) => {
    expect(failure(body(result))).toMatchObject({ kind: "connection", facts: { unsettled: true } });
  });

  test.each(["", "x", "[]", "{}", '{"result":[]}', '{"status":{},"result":[]}', `${body("[]")} x`, '{"status" 1}'])(
    "another text is no answer: %j",
    (text) => expect(failure(text).message).toContain("not one of the source code API"),
  );
});

test("an answer cut at any character is no answer", () => {
  for (const whole of [body(ONE), body("{}", '[{"error":"ERROR #5540: x","code":5540}]')]) {
    for (let at = 0; at < whole.length; at++) expect(failure(whole.slice(0, at)).facts.unsettled).toBe(true);
  }
});

test("a list of rows behind a result that holds an error is read to its end like any other, and one of two results is none", () => {
  const failed = body("{}", '[{"error":"ERROR #5002: x","code":5002}]');
  const second = `${body(failed).slice(0, -1)},"result":${ONE}}`;
  expect(failure(second).facts.unsettled).toBe(true);
  for (let at = second.indexOf('"content"'); at < second.length; at++) {
    expect(failure(second.slice(0, at)).facts.unsettled).toBe(true);
  }
  expect(failure(`{"status":{"errors":[]},"status":{"errors":[]},"result":[]}`).facts.unsettled).toBe(true);
});

describe("an error", () => {
  test("is read from the status, or from the status within the result", () => {
    const errors = '[{"error":"ERROR #5540: SQLCODE: -1 Message: x","code":5540,"id":"SQLCode"},7]';
    const read = [
      { words: "ERROR #5540: SQLCODE: -1 Message: x", number: 5_540 },
      { words: "", number: undefined },
    ];
    expect(readAnswer(body("{}", errors))).toEqual({ errors: read });
    expect(readAnswer(body(`{"status":{"errors":${errors},"summary":""}}`))).toEqual({ errors: read });
    expect(readAnswer(body(ONE, errors))).toEqual({ errors: read });
  });

  test("is read from a whole answer that stands in the place of the result, and nothing else ends the text there", () => {
    const failed = body("{}", '[{"error":"ERROR #5002: x","code":5002}]');
    expect(readAnswer(body(failed).slice(0, -1))).toEqual({ errors: [{ words: "ERROR #5002: x", number: 5_002 }] });
    // Only an error ends an answer so: a result that is whole may be one of several, and so may one cut before it.
    expect(failure(body(ONE).slice(0, -1)).facts.unsettled).toBe(true);
    expect(failure(body(body("{}")).slice(0, -1)).facts.unsettled).toBe(true);
    expect(failure(body(failed).slice(0, -2)).facts.unsettled).toBe(true);
  });
});

describe("the bounds", () => {
  const wide = (count: number): string =>
    `[{"columns":[${Array.from({ length: count }, (_, at) => `{"name":"c${at}","type":"X"}`).join(",")}],"content":[]}]`;

  test("on columns and on sets", () => {
    expect(setsOf(wide(10_000))[0]?.columns).toHaveLength(10_000);
    expect(failure(body(wide(10_001)))).toMatchObject({ kind: "byte-budget-refusal", facts: { unsettled: true } });
    const sets = (count: number): string => `[${Array(count).fill('{"columns":[],"content":[]}').join(",")}]`;
    expect(setsOf(sets(100))).toHaveLength(100);
    expect(failure(body(sets(101))).message).toContain("100 result sets");
  });

  test("on how deep the status goes, and on nothing a cell or an unknown member holds", () => {
    const deep = (levels: number): string => `${"[".repeat(levels)}${"]".repeat(levels)}`;
    expect(failure(`{"status":{"errors":[],"x":${deep(100_000)}},"result":[]}`).facts.unsettled).toBe(true);
    expect(readAnswer(`{"x":${deep(100_000)},"status":{"errors":[]},"result":[]}`)).toEqual({ sets: [] });
    expect(setsOf(`[{"columns":[{"name":"a","type":"X"}],"content":[[${deep(1_000)}]]}]`)[0]?.rows).toEqual([
      [new Nested(deep(1_000))],
    ]);
  });

  test("on values and on rows, before they are all made", () => {
    const of = (rows: string): string => body(`[{"columns":[{"name":"a","type":"X"}],"content":[${rows}]}]`);
    expect(failure(of(`${"[1],".repeat(500_000)}[1]`)).message).toContain("more than 500,000 rows");
    expect(failure(of(`[${"1,".repeat(2_000_000)}1]`)).message).toContain("more than 2,000,000 values");
  });
});

test("a cell of the catalog as a text and as a count", () => {
  expect(["\0", "", null, undefined].map(asText)).toEqual(["", "", "", ""]);
  expect([new Numeral("5"), new Nested("{}"), true, "x"].map(asText)).toEqual(["5", "{}", "true", "x"]);
  expect([new Numeral("5"), "7", "x", "-1", "9".repeat(16), null].map(asCount)).toEqual([
    5,
    7,
    ...Array(4).fill(undefined),
  ]);
});
