/** What a result says beside its rows, and that it says nothing twice. */
import { expect, test } from "bun:test";
import { createNotices, crowded, cutByLimit, noLine, noRange, rowsCut, seriesCut } from "../../src/notices";

test("each is a sentence with what to do", () => {
  const [from, to] = [BigInt("1798751045000000000"), BigInt("1798754645999999999")];
  expect(noRange(from, to)).toBe(
    "No range is written, so the last hour is read, from 2026-12-31T21:04:05Z to 2026-12-31T22:04:05Z. Write another in the first line, such as # since=6h.",
  );
  expect(noLine(from, to)).toBe(
    "The server answers no matching line between 2026-12-31T21:04:05Z and 2026-12-31T22:04:05Z.",
  );
  expect(cutByLimit(500)).toBe(
    "The first 500 lines are shown, as limit says, and more match. Raise limit, or leave it out to page through them.",
  );
  expect(cutByLimit(1)).toStartWith("The first line is shown, as limit says, and more match.");
  expect(crowded(from + BigInt(1), 5_000)).toBe(
    "One request asks for at most 5,000 lines, and as many or more stand at 2026-12-31T21:04:05.000000001Z, so some of them may be missing here. Narrow the query to see them.",
  );
  expect(crowded(from, 1)).toStartWith("One request asks for at most 1 line, and as many or more stand at ");
  expect(rowsCut(50, 1_300)).toBe("The first 50 of 1,300 rows are shown, as limit says.");
  expect(seriesCut(200, 480)).toBe(
    "The first 200 of 480 series are shown: a table holds 1,000 columns and 250,000 cells. Take fewer series with sum by, or a longer step.",
  );
});

test("a notice is said once, with the answer where it is known by then and with the end otherwise", () => {
  const notices = createNotices();
  notices.add("a", "b", "a");
  expect(notices.take()).toEqual({ warnings: [{ message: "a" }, { message: "b" }] });
  expect(notices.take()).toEqual({});
  notices.add("b", "c");
  expect(notices.take()).toEqual({ warnings: [{ message: "c" }] });
});
