/** What stands behind a search: taken out of the results, and told where the server kept fewer rows than were asked for. */
import { expect, test } from "bun:test";
import { readAnswer, type ResultSet } from "../../src/answer";
import { cutShort, groupsDropped, takeMeta } from "../../src/meta";
import { meta, set } from "../helpers/fake-server";

function read(...each: readonly string[]): readonly ResultSet[] {
  const answer = readAnswer(`[${each.join()}]`);
  if ("error" in answer) throw new Error(answer.error);
  return answer.sets;
}
const rows = (count: number) =>
  set(
    ["id:long"],
    Array.from({ length: count }, (_, at) => [at]),
  );

test("is the last set where it was asked for, and never a user's own of the same columns", () => {
  const told = takeMeta(read(rows(2), rows(1), meta(5)), true);
  expect(told.sets.map(({ rows: { length } }) => length)).toEqual([2, 1]);
  expect(told.meta?.get("total_found")).toBe("5");
  expect(takeMeta(read(rows(2), meta(5)), false).sets).toHaveLength(2);
  expect(takeMeta(read(meta(5)), true)).toMatchObject({ sets: [{}], meta: undefined });
  expect(takeMeta(read(rows(2), rows(1)), true)).toMatchObject({ sets: [{}, {}], meta: undefined });
});

test.each([
  [
    "fewer than asked for",
    2,
    100,
    {},
    { offset: 0, limit: 5 },
    "The search found 100 rows, and only 2 of the 5 asked for came: the server keeps no more than max_matches. Raise it with OPTION max_matches.",
  ],
  [
    "at least",
    1_000,
    300_000,
    { total_relation: "gte" },
    { offset: 0, limit: 5_000 },
    "The search found at least 300,000 rows, and only 1,000 of the 5,000 asked for came: the server keeps no more than max_matches. Raise it with OPTION max_matches.",
  ],
  [
    "on a later page",
    2,
    13,
    {},
    { offset: 10, limit: 5 },
    "The search found 13 rows, and only 2 of the 5 asked for came: the server keeps no more than max_matches. Raise it with OPTION max_matches.",
  ],
  ["all asked for", 5, 100, {}, { offset: 0, limit: 5 }, undefined],
  ["all there are", 2, 2, {}, { offset: 0, limit: 5 }, undefined],
  ["all there are behind the offset", 2, 12, {}, { offset: 10, limit: 5 }, undefined],
  ["nothing known of what was asked for", 2, 100, {}, undefined, undefined],
] as const)("%s", (_name, came, found, more, window, sentence) => {
  const told = takeMeta(read(rows(came), meta(found, more)), true);
  expect(cutShort(told, { window })).toBe(sentence as string);
});

test("a figure the server does not write as one says nothing", () => {
  const told = takeMeta(read(rows(1), meta(9, { total_found: "many" })), true);
  expect(cutShort(told, { window: { offset: 0, limit: 5 } })).toBeUndefined();
});

test("more groups than the server keeps are told, since their figures may be too small", () => {
  const told = (found: number) => takeMeta(read(rows(1), meta(found)), true);
  expect(groupsDropped(told(1_001), 1_000)).toBe(
    "This search makes more groups than the 1,000 the server keeps at a time, so some may be missing here, and what is counted or summed in the others may be too small. Give a larger number with OPTION max_matches.",
  );
  expect(groupsDropped(told(1_000), 1_000)).toBeUndefined();
  expect(groupsDropped(told(1_001), undefined)).toBeUndefined();
  expect(groupsDropped(takeMeta(read(rows(1)), true), 1_000)).toBeUndefined();
});
