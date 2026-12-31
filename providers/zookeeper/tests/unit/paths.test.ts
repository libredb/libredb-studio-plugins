/** The rules of a path: what the server refuses, and what it would read as another path. */
import { expect, test } from "bun:test";
import { childOf, parentOf, pathRefusal } from "../../src/paths";

test("a path is taken as the server takes it", () => {
  const long = `/${"x".repeat(8_191)}`;
  for (const path of [
    "/",
    "/a",
    "/a/b",
    "/a b",
    "/it's",
    '/q"q',
    "/\u00fc-\u0436-\u6f22",
    "/back\\slash",
    "/..a",
    "/a..",
    "/.a",
    "/...",
    long,
  ]) {
    expect(pathRefusal(path)).toBeUndefined();
  }
});

test.each([
  ["", "A path begins with /."],
  ["a", "A path begins with /."],
  ["/a/", "A path has no / at its end."],
  ["//", "A path has no / at its end."],
  ["//a", "A path has no empty part."],
  ["/a//b", "A path has no empty part."],
  ["/.", "A path has no part . or .. in it."],
  ["/a/../b", "A path has no part . or .. in it."],
  [`/${"\u00fc".repeat(4_096)}`, "A path takes at most 8,192 bytes."],
])("%j is refused", (path, sentence) => {
  expect(pathRefusal(path)).toBe(sentence);
});

test("a character no name may hold is refused at the start, in the middle and at the end", () => {
  const edges = [
    "\0",
    "\u001f",
    "\u007f",
    "\u009f",
    "\ud800",
    "\udfff",
    "\ue000",
    "\uf8ff",
    "\ufff0",
    "\uffff",
    "\u{1f600}",
  ];
  for (const mark of edges) {
    for (const path of [`/${mark}ab`, `/a${mark}b`, `/ab${mark}`]) {
      expect(pathRefusal(path)).toBe("The path holds a character ZooKeeper does not take.");
    }
  }
  for (const near of [" ", "~", "\u00a0", "\ud7ff", "\uf900", "\uffef"])
    expect(pathRefusal(`/a${near}b`)).toBeUndefined();
});

test("a child and a parent", () => {
  expect([childOf("/", "a"), childOf("/a", "b")]).toEqual(["/a", "/a/b"]);
  expect([parentOf("/a"), parentOf("/a/b"), parentOf("/")]).toEqual(["/", "/a", "/"]);
});
