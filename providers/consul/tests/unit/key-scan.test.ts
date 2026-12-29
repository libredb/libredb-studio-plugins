/** The Keys panel's level: folders and keys, the page marks, what is skipped, and what is said of a filtered list. */
import { describe, expect, test } from "bun:test";
import { refusalOf } from "../helpers/served";
import { session } from "../helpers/session";

const mark = (name: string) => `after:${Buffer.from(name).toString("base64url")}`;
const level = { types: {}, total: 0, cursor: "0" };

test("a level holds its keys and its folders, and one name may be both", async () => {
  const { scan, asked } = await session({ keys: { a: "1", "a/": "2", "a/b": "3", "a/c/d": "4", z: "5" } });
  expect(await scan()).toEqual({ ...level, keys: ["a", "z"], prefixes: ["a/"] });
  // The key named like the folder stands inside it.
  expect(await scan({ pattern: "a/" })).toEqual({ ...level, keys: ["a/", "a/b"], prefixes: ["a/c/"] });
  expect(asked()).toEqual(["GET /v1/kv/?keys=&separator=%2F", "GET /v1/kv/a/?keys=&separator=%2F"]);
});

test("a half-typed name filters its level", async () => {
  const { scan } = await session({ keys: { "app/x": "", apple: "", bat: "" } });
  expect(await scan({ pattern: "ap" })).toEqual({ ...level, keys: ["apple"], prefixes: ["app/"] });
  expect(await scan({ pattern: "q" })).toEqual({ ...level, keys: [], prefixes: [] });
});

test("pages of one name go on behind the last one, also where it is gone", async () => {
  const { scan, server } = await session({ keys: { a: "", "b/x": "", c: "" } });
  expect(await scan({ count: 1 })).toMatchObject({ keys: ["a"], prefixes: [], cursor: mark("a") });
  server.store.delete("a");
  expect(await scan({ count: 1, cursor: mark("a") })).toMatchObject({ prefixes: ["b/"], cursor: mark("b/") });
  expect(await scan({ count: 1, cursor: mark("b/") })).toMatchObject({ keys: ["c"], cursor: "0" });
});

test("names that cannot be opened are counted, and the others stand", async () => {
  const long = "k".repeat(4_097);
  const { scan } = await session({ keys: { "a//b": "", "a/c": "", "a/\ufffd": "", [`a/${long}`]: "", "a/./x": "" } });
  expect(await scan({ pattern: "a/" })).toEqual({
    ...level,
    keys: ["a/c"],
    prefixes: [],
    skipped: { count: 4, reason: "Studio cannot open these names here. kv get -recurse lists them." },
  });
});

describe("a list that may not be whole", () => {
  test("is told as short where the server says so", async () => {
    const open = await session({ keys: { a: "", b: "" } });
    open.server.hidden.add("b");
    expect(await open.scan()).toMatchObject({
      keys: ["a"],
      readOutcome: { scope: "incomplete", endReason: "This token may not read every key here." },
    });
  });

  test("is told as unknown without a token on an agent that denies", async () => {
    const open = await session({
      connection: { password: "" },
      take: () => ({ body: ["a"], headers: { "x-consul-default-acl-policy": "deny" } }),
    });
    expect((await open.scan()).readOutcome?.scope).toBe("unknown");
  });
});

test("a mark of another level, or one nobody wrote, and an odd prefix are refused before anything is sent", async () => {
  const { scan, asked } = await session();
  for (const cursor of [mark("b"), `${mark("a/b")}A`, "after:", "after:_w", "7"]) {
    // oxlint-disable-next-line no-await-in-loop -- one refusal after another.
    expect(await refusalOf(scan({ pattern: "a/", cursor }))).toMatchObject({
      kind: "refused-before-send",
      message: "This page mark was not written for this level. Open the folder again. Nothing was sent.",
    });
  }
  expect((await refusalOf(scan({ pattern: "a//" }))).message).toStartWith("Studio does not list a name that");
  expect(asked()).toEqual([]);
});
