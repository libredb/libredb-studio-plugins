/**
 * The time `readStatementSender` takes: in step with the length of the text, whatever the text holds.
 *
 * A server hands over what anybody sent it, so each case is a text made of the character that costs the reader, or one
 * of its patterns, the most. The cases run in a Node child (./../helpers/node-child.ts), since a pattern that can match
 * in two ways would hold this process for as long as it takes. A case reads a text of one length and one four times as
 * long, each many times, and compares the shortest reading of each with the other's and never with a number of
 * milliseconds: four times the text is about four times the time, and sixteen times for a reading that grows with the
 * square.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { DEFAULT_SQL_GRAMMAR, readStatementSender } from "@libredb/provider-sdk/sql";
import { boundedChild } from "../helpers/node-child";

const CHILD_TIMEOUT_MS = 20_000;
/** The most a text of four times the length may take, in times of the shorter one. */
const MOST_TIMES = 10;

interface ChildDeps {
  readonly DEFAULT_SQL_GRAMMAR: typeof DEFAULT_SQL_GRAMMAR;
  readonly readStatementSender: typeof readStatementSender;
}

interface ChildReport {
  readonly times: number;
  readonly longest: number;
}

/** Runs in the child from its text, so it names nothing outside itself. */
function runCase({ DEFAULT_SQL_GRAMMAR: base, readStatementSender: read }: ChildDeps, name: string): ChildReport {
  const mark = "/*application='shop'*/";
  const filled = (piece: string) => (length: number) => piece.repeat(Math.floor(length / piece.length));
  const inComment = (before: string, piece: string, behind: string) => (length: number) =>
    `select 1 /*${before}${filled(piece)(length - before.length - behind.length)}${behind}*/`;
  const texts: Record<string, (length: number) => string> = {
    "letters in a string": (length) => `select '${filled("x")(length)}' ${mark}`,
    "a list of numbers": (length) => `select * from t where id in (${filled("10000,")(length)}1) ${mark}`,
    "opened comments": filled("/*"),
    "closed comments": filled("/**/"),
    "comments of pairs": filled("/*a='b'*/ "),
    "white space": (length) => `select 1${filled(" ")(length)}${mark}`,
    "line feeds": (length) => `select 1${filled("\n")(length)}${mark}`,
    semicolons: (length) => `select 1 ${mark}${filled(";")(length)}`,
    quotes: filled("'"),
    backslashes: (length) => `select '${filled("\\")(length)}' ${mark}`,
    "dollar signs": filled("$a"),
    letters: filled("x"),
    "comments that open JSON": filled("/*{*/"),
    "comments of a percent sign": filled("/*a='%'*/"),
    "one comment of many percent signs": filled(`/*${"a='%',".repeat(680)}*/`),
  };
  const comments: Record<string, (length: number) => string> = {
    "a comment of backslashes in a quote": inComment("a='", "\\", ""),
    "a comment of letters in a quote that stays open": inComment("a='", "x", ""),
    "a comment of pairs that ends wrong": inComment("", "a='b',", "!"),
    "a comment of spaces before a value": inComment("application:", " ", "x"),
    "a comment of spaces behind a key": inComment("application", " ", "!"),
    "a comment of spaces behind an equals sign": inComment("application=", " ", "!x"),
    "a comment of spaces behind a value": inComment("application='a'", " ", "!"),
    "a comment of spaces inside a value": inComment("application:x", " ", "x"),
    "a comment of a long key": inComment("", "k", "=1"),
    "a comment of commas": inComment("application:a", ",", ""),
    "a comment of percent signs": inComment("application='", "%", "'"),
    "a comment of doubled percent signs before digits": inComment("application='", "%%41", "'"),
    "a comment of control characters": inComment("application='", "\u0007", "'"),
    "a comment of brackets": inComment('{"app":', "[", ""),
    "a comment of closed brackets": (length) =>
      `select 1 /*{"app":${"[".repeat(length / 2 - 10)}${"]".repeat(length / 2 - 10)}}*/`,
    "a comment of escapes in JSON": inComment('{"app":"', "\\\\", '"}'),
    "a comment of an open string in JSON": inComment('{"app":"', "x", ""),
  };
  const text = texts[name] ?? comments[name];
  if (text === undefined) throw new Error(`no case is called ${name}`);
  const [short, long] = name in texts ? [16_384, 65_536] : [1_000, 4_000];
  const grammars = [
    { ...base, blockComment: "nesting" as const },
    { ...base, blockComment: "flat" as const },
  ];
  // Each reading is timed by itself. Several in a row last longer than a busy machine leaves one process alone, and then
  // the time of the others is in every row of the longer text and in none of the shorter one.
  const shortest = (statement: string, readings: number): number => {
    let best = Number.POSITIVE_INFINITY;
    for (let reading = 0; reading < readings; reading++) {
      const started = performance.now();
      for (const grammar of grammars) read(statement, grammar);
      const elapsed = performance.now() - started;
      // The first third also pays for the compiler.
      if (reading >= readings / 3) best = Math.min(best, elapsed);
    }
    return best;
  };
  const readings = name in texts ? 96 : 1_200;
  const first = shortest(text(short), readings);
  const longest = shortest(text(long), readings);
  return { times: longest / first, longest };
}

const CASES = {
  texts: [
    ...["letters in a string", "a list of numbers", "opened comments", "closed comments", "comments of pairs"],
    ...["white space", "line feeds", "semicolons", "quotes", "backslashes", "dollar signs"],
  ],
  comments: [
    ...["backslashes in a quote", "letters in a quote that stays open", "pairs that ends wrong"],
    ...["spaces before a value", "spaces behind a key", "spaces behind an equals sign", "spaces behind a value"],
    ...["spaces inside a value", "a long key", "commas", "percent signs", "doubled percent signs before digits"],
    ...["control characters", "brackets", "closed brackets", "escapes in JSON", "an open string in JSON"],
  ].map((what) => `a comment of ${what}`),
};

const child = boundedChild({
  label: "statement-sender",
  imports: [
    { from: `${import.meta.dir}/../../src/sql/index.ts`, names: ["DEFAULT_SQL_GRAMMAR", "readStatementSender"] },
  ],
  runCase,
  heapLimitMiB: 128,
  timeoutMs: CHILD_TIMEOUT_MS,
});

beforeAll(() => child.build());
afterAll(() => child.remove());

describe("a text of 64 KiB of any kind is read in linear time", () => {
  // Each of these fails to parse or to decode, and a failure costs many times what a sign does. The letters are read by
  // the same walk, so the two times are of one machine.
  test.each(["comments that open JSON", "comments of a percent sign", "one comment of many percent signs"])(
    "%s take no more than ten times what letters take",
    async (name) => {
      const letters = await child.run<ChildReport>("letters");
      const { longest } = await child.run<ChildReport>(name);
      expect(longest / letters.longest).toBeLessThan(MOST_TIMES);
    },
    2 * CHILD_TIMEOUT_MS + 5_000,
  );

  test.each([...CASES.texts, ...CASES.comments])(
    "%s",
    async (name) => {
      const { times } = await child.run<ChildReport>(name);
      expect(times, `four times the text took ${times.toFixed(1)} times as long`).toBeLessThan(MOST_TIMES);
    },
    CHILD_TIMEOUT_MS + 5_000,
  );
});
