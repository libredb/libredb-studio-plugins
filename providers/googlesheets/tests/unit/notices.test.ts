import { expect, test } from "bun:test";
import { MAX_MERGES, Notices } from "../../src/notices";
import { gridRange } from "../helpers/cells";

const said = (notices: Notices) => notices.take().map(({ message }) => message);

test("what was told is not told again", () => {
  const notices = new Notices();
  notices.fault("error", 13, 3);
  notices.say("Once.");
  notices.say("Once.");
  expect(said(notices)).toEqual(["1 cell holds an error of a formula: D14.", "Once."]);
  notices.say("Once.");
  expect(said(notices)).toEqual([]);
  notices.fault("error", 20, 0);
  notices.fault("error", 21, 0);
  notices.fault("loading", 21, 0);
  notices.fault("loading", 22, 0);
  expect(said(notices)).toEqual([
    "2 cells hold an error of a formula, the first at A21.",
    "2 cells were still being computed by Google. Run the request again.",
  ]);
});

test("a merged area is counted once, with the first rows of it that are shown", () => {
  const notices = new Notices();
  notices.setMerges([
    gridRange(0, 8, 0, 12, 2),
    gridRange(0, 1, 1, 6, 2),
    gridRange(0, 20, 0, 21, 1),
    gridRange(0, 0, 0, 1, 2),
  ]);
  notices.shown(5, 10, [0, 1]);
  expect(said(notices)).toEqual(["2 merged areas touch these rows: the value stands in the first cell of each."]);
  notices.shown(5, 20, [0, 1]);
  expect(said(notices)).toEqual([]);
  notices.shown(5, 21, [0, 1]);
  expect(said(notices)).toHaveLength(1);
});

test("a merged area in columns that are not shown is not counted", () => {
  const notices = new Notices();
  notices.setMerges([gridRange(0, 0, 2, 4, 3), gridRange(0, 0, 5, 4, 9)]);
  notices.shown(0, 4, [1, 3]);
  expect(said(notices)).toEqual([]);
});

test("many merged areas over many rows are looked at once each, and the bound is told", () => {
  const notices = new Notices();
  notices.setMerges(Array.from({ length: MAX_MERGES + 5 }, (_, at) => gridRange(0, at, 0, at + 1, 2)));
  const started = performance.now();
  for (let row = 0; row < 80_000; row += 500) notices.shown(0, row + 500, [0]);
  expect(performance.now() - started).toBeLessThan(1_000);
  expect(said(notices)).toEqual([
    "80,000 merged areas touch these rows: the value stands in the first cell of each.",
    "Only 100,000 merged areas were looked at.",
  ]);
});
