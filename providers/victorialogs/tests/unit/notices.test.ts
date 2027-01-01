/** What a result says beside its rows, and that it says nothing twice. */
import { expect, test } from "bun:test";
import {
  createNotices,
  crowded,
  cutByLimit,
  newestRun,
  noLine,
  noRange,
  partOfStorage,
  rowsCut,
  rowsCutByLimit,
  seriesCut,
  stepsCut,
} from "../../src/notices";

const OPEN = BigInt(1) << BigInt(63);
const RANGE = { start: BigInt("1798751045000000000"), end: BigInt("1798754645999999999") };

test("each is a sentence with what to do", () => {
  expect(noRange(RANGE)).toBe(
    "No range is written, so the last hour is read, from 2026-12-31T21:04:05Z to 2026-12-31T22:04:05Z. Write another in the first line, such as # since=6h.",
  );
  expect(noLine(RANGE, false)).toBe(
    "The server answers no matching line between 2026-12-31T21:04:05Z and 2026-12-31T22:04:05Z.",
  );
  expect(noLine(RANGE, true)).toEndWith("22:04:05Z. The query's own _time filter counts too.");
  expect(cutByLimit(500)).toBe(
    "The first 500 lines are shown, as limit says, and more match. Raise limit, or leave it out to page through them.",
  );
  expect(cutByLimit(1)).toStartWith("The first line is shown, as limit says, and more match.");
  expect(crowded(RANGE.start + BigInt(1), 10_000)).toBe(
    "One request asks for at most 10,000 lines, and as many or more stand at 2026-12-31T21:04:05.000000001Z, so some of them may be missing here. Narrow the query to see them.",
  );
  expect(stepsCut(50, 1_300)).toBe("The first 50 of 1,300 rows are shown, as limit says.");
  expect(stepsCut(1, 1_300)).toBe("The first row of 1,300 is shown, as limit says.");
  expect(seriesCut(200, 480)).toBe(
    "The first 200 of 480 series are shown: a table holds 1,000 columns and 250,000 cells. Take fewer series with | stats by, or a longer step.",
  );
});

test("a range that is open at one side is told by the other", () => {
  expect(noLine({ ...RANGE, end: OPEN }, false)).toBe(
    "The server answers no matching line from 2026-12-31T21:04:05Z on.",
  );
  expect(noLine({ ...RANGE, start: -OPEN }, false)).toBe(
    "The server answers no matching line before 2026-12-31T22:04:05Z.",
  );
  expect(newestRun({ ...RANGE, end: OPEN })).toStartWith(
    "This page goes on in the newest run of this query, from 2026-12-31T21:04:05Z on. If ",
  );
});

test("a cut of rows says what reads every line, where the pipe that made them rows can be written so", () => {
  const cut =
    "The first 10,000 rows are shown, and there are more. Choose them with | sort by and | limit, or narrow the query.";
  expect(rowsCut(10_000, "stats")).toBe(cut);
  for (const pipe of ["fields", "keep"]) {
    expect(rowsCut(10_000, pipe)).toBe(`${cut} Keep _time among the fields to read every line page by page.`);
  }
  for (const pipe of ["unpack_json", "unpack_logfmt"]) {
    expect(rowsCut(10_000, pipe)).toBe(
      `${cut} Write keep_original_fields behind | ${pipe} to read every line page by page.`,
    );
  }
  expect(rowsCut(1, "stats")).toStartWith("The first row is shown, and there are more.");
  expect(rowsCutByLimit(50)).toBe("The first 50 rows are shown, as limit says, and there are more.");
});

test("an answer of a part of the storage is told of, and one that may be", () => {
  const told =
    "Part of the server's storage did not answer, so lines may be missing here. The query's own options allow such an answer.";
  expect(partOfStorage(true, true, "lines")).toEqual([told]);
  expect(partOfStorage(true, false, "rows")).toEqual([told.replace("lines", "rows")]);
  expect(partOfStorage(false, true, "lines")).toEqual([]);
  expect(partOfStorage(undefined, false, "lines")).toEqual([]);
  expect(partOfStorage(undefined, true, "lines")).toEqual([
    "The query's own options allow an answer from a part of the storage, and this server does not say whether this is one.",
  ]);
});

test("a notice is said once, with the answer where it is known by then and with the end otherwise", () => {
  const notices = createNotices();
  notices.add("a", "b", "a");
  expect(notices.take()).toEqual({ warnings: [{ message: "a" }, { message: "b" }] });
  expect(notices.take()).toEqual({});
  notices.add("b", "c");
  expect(notices.take()).toEqual({ warnings: [{ message: "c" }] });
});
