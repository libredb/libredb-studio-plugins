/** What a server answered to the package's own statements, replayed: `tests/live/saphana-live.ts --capture` writes it. */
import { describe, expect, test } from "bun:test";
import { decodeAnswer, neededPart, PART } from "../../src/codec";
import { CursorReader, resultSets } from "../../src/result";
import { readServerError, serverFailure } from "../../src/server-failure";
import { typeName } from "../../src/values";
import answers from "../fixtures/answers.json" with { type: "json" };

type Name = keyof typeof answers;
const answerTo = (name: Name) => decodeAnswer(Buffer.from(answers[name].answer, "hex"));

async function read(name: Name) {
  const [set] = resultSets(answerTo(name));
  if (set === undefined) throw new Error("no result");
  const reading = { commits: true, mostRows: 100 };
  const cursor = new CursorReader({ shown: String } as never, set, reading, new AbortController().signal);
  cursor.start();
  return { types: set.columns.map(typeName), rows: (await cursor.read()).rows };
}

describe("a row", () => {
  test("holds each type as the server's text has it, under the type's name", async () => {
    expect(await read("a value of each type")).toEqual({
      types: [
        ...["TINYINT", "BIGINT", "DECIMAL(10,2)", "DECIMAL", "REAL", "BOOLEAN", "DATE", "TIME", "TIMESTAMP"],
        ...["VARCHAR(3)", "VARBINARY(2)", "ALPHANUM(4)", "NCLOB"],
      ],
      rows: [
        [
          ...[255, "9223372036854775807", "-1.50", "1.5", 0.1, true, "1582-10-04", "23:59:59"],
          ...["2024-02-29 01:02:03.1234567", "é😀", String.raw`\x00ff`, "0012", "é😀"],
        ],
      ],
    });
  });

  test("holds the NULL of each type", async () => {
    expect((await read("a NULL of each type")).rows).toEqual([Array.from({ length: 13 }, () => null)]);
  });
});

test("the second result of a block comes with its cursor and without its rows", () => {
  const sets = resultSets(answerTo("two results of one block"));
  expect(sets.map(({ columns, rows }) => [columns.map(({ name }) => name), rows.count])).toEqual([
    [["A"], 1],
    [["B", "C"], 0],
  ]);
});

describe("a refusal", () => {
  const places: Readonly<Record<string, number | undefined>> = {
    "a syntax error": 20,
    "a syntax error at the first word": 1,
    "no such table": 15,
    "no such column": 13,
    "no such function": 8,
    "no such procedure": 6,
    "no such schema": 12,
    "a table that is there": 30,
    "a key that is there": undefined,
    "a division by zero": undefined,
    "a text that is no number": undefined,
    "a number that is too large": undefined,
    "a NULL in a key": 1,
    "more values than columns": 34,
    "a column named twice": 38,
    "a column of two tables": 8,
    "a column outside GROUP BY": 8,
    "a sum in WHERE": 27,
    "a subquery of two rows": undefined,
    "a day that is none": undefined,
    "a union of two widths": 1,
    "no such sequence": 8,
    "no such user": 11,
    "a grant to oneself": undefined,
    "a date in a sum": 28,
    "a procedure cut at its first END IF": 54,
  };

  test.each(Object.entries(places))("for %s is told in the server's words, at its place", (name, position) => {
    const { statement, ...said } = answers[name as Name] as { statement: string; message?: string };
    const answer = answerTo(name as Name);
    expect(answer.failed).toBe(true);
    const failure = serverFailure(readServerError(neededPart(answer, PART.error)), {
      forms: [],
      statement,
      readOnly: false,
    });
    expect(failure).toMatchObject({ kind: "query", message: said.message?.trim() });
    expect(failure.facts.position).toBe(position as number);
  });
});
