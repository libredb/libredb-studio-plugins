/** The Keys panel's pages, each level held to a model of the whole list, and the cursor between two of them. */
import { describe, expect, test } from "bun:test";
import { checkKeyScanAnswer, type KeyScanRequest } from "@libredb/provider-sdk/calls";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { readCursor, type Scope, writeCursor } from "../../src/cursor";
import { scanKeys } from "../../src/key-scan";
import { fileNameOf } from "../../src/names";
import type { AzureRequest, Resource } from "../../src/requests";
import { answerOf, blobsOf, listOf, sending } from "../helpers/answers";

const SHAPE = manifest.engines[0]!.objects.keyScan as never;
const CONTAINERS = ["alpha", "reports", "reports-old", "web"];
const BLOBS = ["a/1", "a/2", "a/b/3", "a/b/4", "a//5", "big", "trail/", "trail/6", "ü b/7", "x<&>y", "z"];

/** The names of one level as the service lists them: each folder once, in the order of the names. */
function level(prefix: string, delimiter: string | undefined): readonly string[] {
  const names = BLOBS.filter((name) => name.startsWith(prefix)).map((name) => {
    const at = delimiter === undefined ? -1 : name.indexOf(delimiter, prefix.length);
    return at < 0 ? name : name.slice(0, at + 1);
  });
  return [...new Set(names)];
}

function pageOf(names: readonly string[], count: number, marker = "0") {
  const start = Number(marker);
  const page = names.slice(start, start + count);
  return { page, next: start + count < names.length ? String(start + count) : "" };
}

/** An account whose every second answer about blobs holds no name where `hasEmpty`. */
function account(hasEmpty = false) {
  let asked = 0;
  return sending({
    containers: ({ prefix = "", count, marker }) => {
      const { page, next } = pageOf(
        CONTAINERS.filter((name) => name.startsWith(prefix)),
        count,
        marker,
      );
      return answerOf(listOf("Containers", page, next));
    },
    blobs: ({ prefix = "", delimiter, count, marker = "0" }: AzureRequest<"blobs">) => {
      asked += 1;
      const [place = "0"] = marker.split("/");
      if (hasEmpty && asked % 2 === 1) return answerOf(blobsOf([], `${place}/${asked}`));
      const { page, next } = pageOf(level(prefix, delimiter), count, place);
      const isFolder = (name: string) => delimiter !== undefined && name.endsWith("/") && name !== prefix;
      return answerOf(blobsOf(page, next, isFolder));
    },
  });
}

async function walk(send: ReturnType<typeof account>["send"], request: Omit<KeyScanRequest, "cursor">) {
  const [keys, folders]: [string[], string[]] = [[], []];
  let cursor = "0";
  do {
    const asked = { ...request, cursor };
    // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
    const answer = await scanKeys(send, asked);
    expect(checkKeyScanAnswer(asked, SHAPE, answer)).toMatchObject({ kind: "read" });
    keys.push(...answer.keys);
    folders.push(...(answer.prefixes ?? []));
    cursor = answer.cursor;
  } while (cursor !== "0");
  return { keys, folders };
}

const inContainer = (names: readonly string[]) => names.map((name) => `reports/${name}`);

describe.each([1, 2, 3, 7, 1_000])("by pages of %d names", (count) => {
  test("the first level is the containers, those a prefix begins included", async () => {
    const { send } = account();
    expect(await walk(send, { count, level: true })).toEqual({ keys: [], folders: CONTAINERS.map((c) => `${c}/`) });
    expect((await walk(send, { count, level: true, pattern: "repo" })).folders).toEqual(["reports/", "reports-old/"]);
  });

  test.each(["", "a/", "a/b/", "a//", "trail/", "big", "none"])(
    "the level %j is its folders and its blobs",
    async (prefix) => {
      for (const hasEmpty of [false, true]) {
        const names = level(prefix, "/");
        const isFolder = (name: string) => name.endsWith("/") && name !== prefix;
        // oxlint-disable-next-line no-await-in-loop -- one walk after another, so a failure names its own.
        expect(await walk(account(hasEmpty).send, { count, level: true, pattern: `reports/${prefix}` })).toEqual({
          keys: inContainer(names.filter((name) => !isFolder(name))),
          folders: inContainer(names.filter(isFolder)),
        });
      }
    },
  );

  test("a walk of blobs alone has no folders", async () => {
    const { send } = account(true);
    expect(await walk(send, { count, pattern: "reports/a" })).toEqual({
      keys: inContainer(BLOBS.filter((name) => name.startsWith("a"))),
      folders: [],
    });
  });
});

test("a blob is told with its size, and a directory as one", async () => {
  const { send } = account();
  const answer = await scanKeys(send, { cursor: "0", count: 9, pattern: "reports/a/", level: true });
  expect(answer).toMatchObject({ types: { "reports/a/1": "1 B", "reports/a/2": "2 B" }, total: 0 });
  const directory =
    "<EnumerationResults><Blobs><Blob><Name>d</Name><Properties><ResourceType>directory</ResourceType></Properties></Blob></Blobs></EnumerationResults>";
  const { types } = await scanKeys(sending({ blobs: () => answerOf(directory) }).send, {
    cursor: "0",
    count: 9,
    pattern: "reports/",
  });
  expect(types).toEqual({ "reports/d": "directory" });
});

describe("answers without a name", () => {
  test("are followed for ten requests, and then the page is given with its cursor", async () => {
    let asked = 0;
    const { send, sent } = sending({ blobs: () => answerOf(blobsOf([], String((asked += 1)))) });
    const answer = await scanKeys(send, { cursor: "0", count: 5, pattern: "reports/", level: true });
    expect(answer).toMatchObject({ keys: [], prefixes: [], cursor: expect.stringMatching(/^azc:1:/) });
    expect(sent).toHaveLength(10);
  });

  test("that go on from the same place end the walk", async () => {
    const { send } = sending({ blobs: () => answerOf(blobsOf(["a"], "same")) });
    const first = await scanKeys(send, { cursor: "0", count: 1, pattern: "reports/" });
    await expect(scanKeys(send, { cursor: first.cursor, count: 1, pattern: "reports/" })).rejects.toThrow(
      "The server answered the same place twice, so the walk was stopped.",
    );
  });
});

test("a connection to one resource has that one container, and nothing is sent for it", async () => {
  const { send, sent } = account();
  const first = (only: Resource, pattern?: string) =>
    scanKeys(send, { cursor: "0", count: 9, level: true, ...(pattern === undefined ? {} : { pattern }) }, only);
  expect(await first({ kind: "container", name: "reports" })).toMatchObject({ prefixes: ["reports/"], cursor: "0" });
  expect(await first({ kind: "container", name: "reports" }, "x")).toMatchObject({ prefixes: [] });
  expect(await first({ kind: "queue", name: "reports" })).toMatchObject({ prefixes: [], cursor: "0" });
  expect(sent).toEqual([]);
});

describe("a request the panel does not make", () => {
  const scope: Scope = { container: "reports", prefix: "a/", level: true };
  test.each<[Partial<KeyScanRequest>, string]>([
    [{ count: 0 }, "A page holds 1 to 1,000 names."],
    [{ count: 1_001 }, "A page holds 1 to 1,000 names."],
    [
      { pattern: "reports", level: undefined },
      "A walk of blobs alone reads one container. Begin the prefix with its name and a slash, such as reports/.",
    ],
    [{ pattern: `reports/${"a".repeat(1_025)}` }, "A prefix holds at most 1,024 characters."],
    [{ cursor: "1" }, "This page's cursor is not one the Keys panel wrote. Start the walk again."],
    [
      { cursor: writeCursor({ ...scope, level: false }, "x") },
      "This cursor belongs to another container, prefix or level. Start the walk again.",
    ],
  ])("%j", async (request, sentence) => {
    const { send, sent } = account();
    const asked = { cursor: "0", count: 5, pattern: "reports/a/", level: true, ...request } as KeyScanRequest;
    await expect(scanKeys(send, asked)).rejects.toThrow(`${sentence} Nothing was sent.`);
    expect(sent).toEqual([]);
  });
});

describe("a cursor", () => {
  const scope: Scope = { container: "reports", prefix: "a/", level: true };
  test("leads back to its place, whatever signs it has", () => {
    for (const place of ["2!92!MDAwMDE0IWEgYi/DvCcrJSY=", "/acc/ü 日本", "x"]) {
      expect(readCursor(scope, writeCursor(scope, place)!)).toBe(place);
    }
  });

  test("of another container, prefix or level is told from one nobody wrote", () => {
    const text = writeCursor(scope, "x")!;
    expect(readCursor({ ...scope, container: undefined }, text)).toBeNull();
    expect(readCursor({ ...scope, prefix: "a" }, text)).toBeNull();
    expect(readCursor({ ...scope, level: false }, text)).toBeNull();
    const other = text.slice(0, text.lastIndexOf(":") + 1);
    for (const wrong of [
      "",
      "azc:1:",
      "azc:1:x:y",
      other,
      `${other}eB`,
      `${other}gA`,
      `${text}=`,
      text.replace("1", "2"),
    ]) {
      expect(readCursor(scope, wrong)).toBeUndefined();
    }
  });

  test("is not longer than 12,288 characters", () => {
    expect(writeCursor(scope, "x".repeat(9_178))).toHaveLength(12_288);
    expect(writeCursor(scope, "x".repeat(9_179))).toBeUndefined();
  });
});

describe("a place that is too long for a cursor", () => {
  test("ends the walk with what makes it shorter", async () => {
    const { send } = sending({ blobs: () => answerOf(blobsOf(["a"], "x".repeat(10_000))) });
    await expect(scanKeys(send, { cursor: "0", count: 1, pattern: "reports/" })).rejects.toThrow(
      "The place this list goes on from is too long for a cursor. Write a longer prefix.",
    );
  });
});

test.each([
  ["a/b/c.csv", "c.csv"],
  ["trail/", "trail"],
  ["//", "//"],
  [`${"x".repeat(1_100)}.csv`, `${"x".repeat(1_020)}.csv`],
  [`x.${"y".repeat(1_100)}`, `x.${"y".repeat(1_022)}`],
  [`${"x".repeat(1_023)}\u{1f600}`, "x".repeat(1_023)],
])("the blob %# is a file of its last part", (blob, name) => {
  expect(fileNameOf(blob)).toBe(name);
});
