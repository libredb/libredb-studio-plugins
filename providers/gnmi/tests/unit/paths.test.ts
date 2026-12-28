/** The two spellings of a path, each key value whole through both, and what each refuses. */
import { describe, expect, test } from "bun:test";
import {
  askedText,
  childOf,
  compareUtf8,
  parseKeysPath,
  parseRequestPath,
  type Path,
  requestPath,
  samePath,
  segment,
  startsWithPath,
  visible,
} from "../../src/paths";

/** Key values a device or a careless user puts into a list, the ones that end a segment, a key or an escape among them. */
const ODD_VALUES = [
  "Ethernet1/0",
  "a]b",
  "a[b",
  "a\\b",
  "a=b",
  "a%2Fb",
  "a b",
  "",
  "*",
  'say "hi"',
  "\u65e5\u672c\ud83d\ude00",
  "line\nbreak",
  "right\u202eleft",
];

const keysPath = (path: Path) => path.map(segment).join("/");

const interfaceOf = (name: string): Path => [
  { name: "openconfig-interfaces:interfaces", key: {} },
  { name: "interface", key: { name } },
];

describe("both spellings", () => {
  test.each(ODD_VALUES)("the key value %j comes back whole", (value) => {
    const path = interfaceOf(value);
    expect(samePath(parseRequestPath(requestPath(path)), path)).toBe(true);
    const keys = keysPath(path);
    expect(samePath(parseKeysPath(keys), path)).toBe(true);
    // The Keys panel splits at every separator, so a value must not add one, nor anything a reader cannot see.
    expect(keys.split("/")).toHaveLength(2);
    expect(visible(keys)).toBe(keys);
  });

  test("are written as the document states them, keys in the order of their names", () => {
    const path = [...interfaceOf("Ethernet1/0"), { name: "protocol", key: { name: "BGP", identifier: "a]" } }];
    expect(requestPath(path)).toBe(
      "/openconfig-interfaces:interfaces/interface[name=Ethernet1/0]/protocol[identifier=a\\]][name=BGP]",
    );
    expect(keysPath(path)).toBe(
      "openconfig-interfaces:interfaces/interface[name=Ethernet1%2F0]/protocol[identifier=a%5D][name=BGP]",
    );
  });

  test("a key may be called __proto__", () => {
    const path = parseRequestPath("/a[__proto__=x]");
    expect(requestPath(path)).toBe("/a[__proto__=x]");
  });
});

describe("a path that cannot be sent", () => {
  test.each([
    ["interfaces", "does not start with /"],
    ["/a//b", "an element name is empty"],
    ["/a/", "an element name is empty"],
    ["/a[name", "not followed by a key name and ="],
    ["/a[name=b", "never closed"],
    ["/a[name=b\\]", "never closed"],
    ["/a[=b]", "a key name is empty"],
    ["/a[k=1][k=2]", "names the key k twice"],
    ["/a[k=1]b", "followed by neither / nor ["],
    ["/a]b", "holds a space, a control character or one of"],
    ["/a\u0000b", "holds a space, a control character or one of"],
    ["/a[k=\ud800]", "an unpaired surrogate"],
  ])("%j", (text, problem) => {
    expect(() => parseRequestPath(text)).toThrow(problem);
  });

  test.each([
    ["a//b", "a segment is not a name"],
    ["a[k]", "a segment is not a name"],
    ["a[k=1", "a segment is not a name"],
    ["a%zz", "a % that starts no character code"],
    ["a[k=1][k=2]", "names the key k twice"],
    ["a\ud800", "an unpaired surrogate"],
  ])("%j in the Keys panel", (text, problem) => {
    expect(() => parseKeysPath(text)).toThrow(problem);
  });
});

describe("module prefixes", () => {
  const path = parseRequestPath;

  test("a child loses a prefix that repeats its parent's module and keeps another", () => {
    const parent = path("/m:a/b");
    expect(childOf(parent, { name: "m:c", key: {} }).name).toBe("c");
    expect(childOf(parent, { name: "aug:c", key: {} }).name).toBe("aug:c");
    expect(childOf(path("/m:a/aug:b"), { name: "m:c", key: {} }).name).toBe("m:c");
    expect(childOf([], { name: "m:a", key: {} }).name).toBe("m:a");
  });

  test("an answered element without a prefix is no difference, and one with it is held to the module asked for", () => {
    const asked = path("/m:top/aug:added/note");
    for (const answered of [
      "/m:top/added/aug:note",
      "/top/aug:added/note",
      "/m:top/aug:added/aug:note",
      "/top/added/note",
    ]) {
      expect(samePath(path(answered), asked)).toBe(true);
    }
    expect(samePath(path("/m:top/added/m:note"), asked)).toBe(false);
    expect(samePath(path("/m:top/types/aug:small"), path("/m:top/types/small"))).toBe(false);
    expect(startsWithPath(path("/m:top/added/aug:inner/aug:note"), path("/m:top/aug:added/inner"))).toBe(true);
  });

  test("paths are the same where one side names no module, and differ where both do", () => {
    expect(samePath(path("/m:a/m:b"), path("/a/b"))).toBe(true);
    expect(samePath(path("/m:a/b"), path("/m:a/m:b"))).toBe(true);
    expect(samePath(path("/m:a/aug:b"), path("/m:a/b"))).toBe(false);
    expect(samePath(path("/a[k=1]"), path("/a[k=2]"))).toBe(false);
    expect(samePath(path("/a[k=1]"), path("/a"))).toBe(false);
    expect(startsWithPath(path("/a/b/c"), path("/a/b"))).toBe(true);
    expect(startsWithPath(path("/a"), path("/a/b"))).toBe(false);
  });
});

test("names are ordered by their UTF-8 bytes", () => {
  expect(["\uffee", "\ud83d\ude00", "z", "a"].sort(compareUtf8)).toEqual(["a", "z", "\uffee", "\ud83d\ude00"]);
});

test("a sentence names the first path, cut, and how many more there are", () => {
  const path = parseRequestPath("/a[k=x\u202ey]");
  expect(askedText([path])).toBe("/a[k=x\\u{202e}y]");
  expect(askedText([path, path, path])).toBe("/a[k=x\\u{202e}y] and 2 more");
  expect(askedText([parseRequestPath(`/${"a".repeat(400)}`)])).toHaveLength(303);
});
