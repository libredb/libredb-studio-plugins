/** The order of snapshots, and what the current one comes from. */
import { expect, test } from "bun:test";
import { parseExact } from "@libredb/provider-sdk/values";
import type { Figure, Snapshot } from "../../src/answers";
import {
  ancestry,
  currentIdOf,
  lacksOlder,
  newestEntryFirst,
  newestFirst,
  refNamesOf,
  refsOf,
} from "../../src/history";

const big = (digits: string): Figure => parseExact(digits) as Figure;
const snapshot = (id: Figure, more: Partial<Snapshot> = {}): Snapshot => ({ "snapshot-id": id, ...more });
const ids = (all: readonly { readonly "snapshot-id": Figure }[]) => all.map((each) => each["snapshot-id"]);

test("the newest stands first: by its time, then its number, then its id", () => {
  const all = [
    snapshot(1, { "timestamp-ms": 5, "sequence-number": 1 }),
    snapshot(2, { "timestamp-ms": 9 }),
    snapshot(3, { "timestamp-ms": 5, "sequence-number": 2 }),
    snapshot(4),
  ];
  expect(ids(newestFirst(all))).toEqual([2, 3, 1, 4]);
  const [small, large] = [big("9007199254740993"), big("9007199254740995")];
  expect(ids(newestFirst([snapshot(small), snapshot(large)]))).toEqual([large, small]);
  expect(ids(newestFirst([snapshot(1.5), snapshot(large)]))).toEqual([large, 1.5]);
});

test("of two entries of one time the later one of the log stands first", () => {
  const log = [1, 2, 3].map((id) => ({ "snapshot-id": id, "timestamp-ms": id === 3 ? 9 : 5 }));
  expect(ids(newestEntryFirst(log))).toEqual([3, 2, 1]);
});

test("a snapshot has the names of its branches and tags", () => {
  const refs = { b: { "snapshot-id": 1 }, a: { "snapshot-id": 1 }, c: { "snapshot-id": 2 } };
  expect(refsOf({ refs }).map(([name]) => name)).toEqual(["a", "b", "c"]);
  expect([...refNamesOf({ refs })]).toEqual([
    ["1", ["a", "b"]],
    ["2", ["c"]],
  ]);
  expect(refsOf({})).toEqual([]);
  // The format has the branch main on the current snapshot where a table states no branches at all.
  expect(refsOf({ "current-snapshot-id": 7 })).toEqual([["main", { "snapshot-id": 7, type: "branch" }]]);
  expect(refsOf({ "current-snapshot-id": -1 })).toEqual([]);
  expect(refsOf({ "current-snapshot-id": 7, refs: {} })).toEqual([]);
});

test("-1 is no current snapshot", () => {
  expect([{}, { "current-snapshot-id": -1 }, { "current-snapshot-id": 7 }].map(currentIdOf)).toEqual([
    undefined,
    undefined,
    "7",
  ]);
});

test("the parents say what the current one comes from, as far as they are kept", () => {
  const all = [snapshot(1), snapshot(2, { "parent-snapshot-id": 1 }), snapshot(3, { "parent-snapshot-id": 1 })];
  const whole = ancestry({ snapshots: all, "current-snapshot-id": 2 });
  expect(["1", "2", "3"].map(whole)).toEqual([true, true, false]);
  const cut = ancestry({ snapshots: all.slice(1), "current-snapshot-id": 2 });
  expect(["1", "2", "3"].map(cut)).toEqual([true, true, undefined]);
});

test("a ring of parents ends", () => {
  const ring = [snapshot(1, { "parent-snapshot-id": 2 }), snapshot(2, { "parent-snapshot-id": 1 })];
  const isAncestor = ancestry({ snapshots: ring, "current-snapshot-id": 1 });
  expect(["1", "2", "3"].map(isAncestor)).toEqual([true, true, false]);
});

test("older snapshots are missed where the oldest has a parent that is not there, or a later number", () => {
  expect(lacksOlder([])).toBe(false);
  expect(lacksOlder([snapshot(1)])).toBe(false);
  expect(lacksOlder([snapshot(1, { "sequence-number": 1, "parent-snapshot-id": -1 })])).toBe(false);
  expect(lacksOlder([snapshot(2, { "parent-snapshot-id": 1 })])).toBe(true);
  expect(lacksOlder([snapshot(2, { "sequence-number": 4 })])).toBe(true);
  // A clock that went back puts a snapshot before its parent, which is there.
  expect(lacksOlder([snapshot(1), snapshot(2, { "parent-snapshot-id": 1 })])).toBe(false);
});
