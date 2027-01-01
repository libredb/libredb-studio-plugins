/** What a result says beside its rows, and that it says nothing twice. */
import { expect, test } from "bun:test";
import {
  aboutRange,
  createNotices,
  crowded,
  cutByLimit,
  groupsCut,
  groupsUnread,
  newestRun,
  STORAGE_RED,
  wholeReadCut,
} from "../../src/notices";

const [start, end] = [1798751045000, 1798754645000];
const range = { query: "*", start, end, streams: [], rangeStated: true };

test("each is a sentence with what to do", () => {
  expect([
    STORAGE_RED,
    ...aboutRange({ ...range, rangeStated: false }, "unknown", false),
    ...aboutRange({ ...range, query: "timestamp:x" }, undefined, true),
    newestRun(start, end),
    cutByLimit(500),
    cutByLimit(1),
    crowded(start + 1, 10_000),
    wholeReadCut(10_000),
    wholeReadCut(1),
    groupsCut(15, 97, 10_000),
    groupsCut(1, 2, 1),
    groupsUnread(10_000),
    groupsUnread(4_347, "fewer figures"),
    groupsUnread(1, "a longer step"),
  ]).toEqual([
    "The storage behind Graylog reports its state as red: a part of it does not answer, so messages may be missing here.",
    "Graylog does not tell this sign-in the state of its storage, so whether messages are missing is not known.",
    "No range is written, so the last hour is read, from 2026-12-31T21:04:05Z to 2026-12-31T22:04:05Z. Write another in the first line, such as # since=6h.",
    "The server answers no matching message between 2026-12-31T21:04:05Z and 2026-12-31T22:04:05Z.",
    'The query\'s own filter on timestamp counts too. Graylog reads a time there as "2026-12-20 23:00:00.000".',
    "This page goes on in the newest run of this query, from 2026-12-31T21:04:05Z to 2026-12-31T22:04:05Z. If the messages above it are of an earlier run, as in another tab, run the query again.",
    "The first 500 messages are shown, as limit says, and more match. Raise limit, or leave it out to page through them.",
    "The first message is shown, as limit says, and more match. Raise limit, or leave it out to page through them.",
    "A search reaches at most 10,000 messages of one millisecond, and more stand at 2026-12-31T21:04:05.001Z, so some of them are missing here. Narrow the query to see them.",
    "The first 10,000 messages are read, the most one call takes, and more match. Read the rest with a narrower range.",
    "The first message is read, the most one call takes, and more match. Read the rest with a narrower range.",
    "The 15 groups with the most messages are shown, of 97. Raise limit to see more.",
    "The group with the most messages is shown, of 2. Narrow the query to see the others.",
    "There are more than 10,000 groups here, so figures can be too low and a larger group can be missing. Narrow the query.",
    "There are more than 4,347 groups here, so figures can be too low and a larger group can be missing. Narrow the query, or take fewer figures.",
    "There is more than one group here, so figures can be too low and a larger group can be missing. Narrow the query, or take a longer step.",
  ]);
});

test("of a range that is full nothing is said, and with a red state not that it is empty", () => {
  expect(aboutRange(range, undefined, false)).toEqual([]);
  expect(aboutRange(range, "red", true)).toEqual([STORAGE_RED]);
  expect(aboutRange(range, "unknown", true)).toHaveLength(2);
});

test("a notice is said once, with the answer where it is known by then and with the end otherwise", () => {
  const notices = createNotices();
  notices.add("a", "b", "a");
  expect(notices.take()).toEqual({ warnings: [{ message: "a" }, { message: "b" }] });
  expect(notices.take()).toEqual({});
  notices.add("b", "c");
  expect(notices.take()).toEqual({ warnings: [{ message: "c" }] });
});
