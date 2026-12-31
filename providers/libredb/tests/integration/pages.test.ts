/**
 * The rows of `prefix` and `range` as Studio asks for them, through the served record: the page it names, the parts a
 * larger page is read in and what is written between two of them, values too large to be shown as every other is, the
 * agent's read, which ends at its budget, and the scan of the tree, which ends where the names take too much.
 *
 * That none of it makes a text of the rest of the store is held under a small heap, in ../unit/build.test.ts.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Database, doc, open } from "@libredb/libredb";
import type { PageBound, ProviderImpl, ResultSource, RowBatch } from "@libredb/provider-sdk/calls";
import type { ServedHandle } from "@libredb/provider-sdk/testing";
import {
  AGENT_STATEMENTS,
  callContext,
  EDITOR,
  opened,
  query,
  readOnly,
  refusalOf,
  rejection,
} from "../helpers/served";

const MIB = 1024 * 1024;

const directories: string[] = [];
const sessions: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((close) => close()));
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A store holding `entries`, written in one transaction, and whatever `write` adds. */
function storeOf(entries: Iterable<readonly [key: string, value: string]>, write?: (db: Database) => void): string {
  const directory = mkdtempSync(path.join(tmpdir(), "libredb-pages-"));
  directories.push(directory);
  const file = path.join(directory, "store.libredb");
  const db = open({ path: file });
  db.transact((tx) => {
    for (const [key, value] of entries) tx.set(Buffer.from(key), Buffer.from(value));
  });
  write?.(db);
  db.close();
  return file;
}

async function session(file: string, policy = EDITOR) {
  const { provider, handle } = await opened(file, { policy });
  sessions.push(() => provider.close(handle, callContext()));
  return { provider, handle };
}

type Session = Awaited<ReturnType<typeof session>>;

const n = (i: number): string => `n:${String(i).padStart(4, "0")}`;
const numbered = (count: number, value = "v"): [string, string][] =>
  Array.from({ length: count }, (_, i) => [n(i), value]);

/** The answer to `statement`, and its one result. */
async function run({ provider, handle }: Session, statement: string, page: PageBound = { unlimited: true }) {
  const answer = await provider.console.execute(handle, { statement, page }, callContext());
  return { answer, source: answer.results[0] as ResultSource };
}

/** What one pull answers that has room for every row the source holds. */
const pull = (source: ResultSource): Promise<RowBatch> =>
  source.next({ maxRows: 1_000_000, maxBytes: 64 * MIB, measure: () => 1, readsNextRowBytes: true });

const keysOf = ({ rows }: RowBatch): string[] => rows.map(([key]) => String(key));

/** The batches that are left, to the last. */
async function rest(source: ResultSource): Promise<RowBatch[]> {
  const batches: RowBatch[] = [];
  do {
    // A source that never ends would fill the memory of the test process: no timer runs between two of its parts.
    if (batches.length === 100) throw new Error("the source has not ended after 100 parts");
    batches.push(await pull(source));
  } while (batches.at(-1)?.done === false);
  return batches;
}

const restOfKeys = async (source: ResultSource): Promise<string[]> => (await rest(source)).flatMap(keysOf);

const refusedRun = async (on: Session, statement: string, page?: PageBound) =>
  refusalOf(await rejection(run(on, statement, page)));

describe("a page", () => {
  test("is the rows behind its offset, up to its limit, with their count", async () => {
    const on = await session(storeOf(numbered(10)));
    const pages: [string, PageBound, string[]][] = [
      ["prefix n:", { limit: 4, offset: 0 }, [n(0), n(1), n(2), n(3)]],
      ["prefix n:", { limit: 4, offset: 7 }, [n(7), n(8), n(9)]],
      ["prefix n:", { limit: 4, offset: 10 }, []],
      [`range ${n(2)} ${n(6)}`, { limit: 2, offset: 1 }, [n(3), n(4)]],
      [`range ${n(2)} ${n(6)}`, { limit: 50, offset: 0 }, [n(2), n(3), n(4), n(5)]],
      ["range z a", { limit: 50, offset: 0 }, []],
    ];
    for (const [statement, page, keys] of pages) {
      const { answer, source } = await run(on, statement, page);
      expect(answer.pageApplied).toBe(true);
      expect(source.rowCount).toBe(keys.length);
      expect(await restOfKeys(source)).toEqual(keys);
    }
  });

  test("is not applied where every row is asked for, nor to a command that answers one row", async () => {
    const on = await session(storeOf(numbered(10)));
    const all = await run(on, "prefix n:");
    expect(all.answer.pageApplied).toBe(false);
    expect(all.source.rowCount).toBe(10);
    for (const statement of [`get ${n(1)}`, `put ${n(1)} w`, `delete ${n(1)}`]) {
      const { answer, source } = await run(on, statement, { limit: 50, offset: 0 });
      expect(answer.pageApplied).toBe(false);
      expect(source.rowCount).toBe(1);
    }
  });

  test("does not count the library's own keys, neither as skipped nor as read", async () => {
    const file = storeOf(numbered(3), (db) => doc(db, "a").put("1", { text: "x" }));
    const { source } = await run(await session(file), 'range "" z', { limit: 2, offset: 1 });
    expect(await restOfKeys(source)).toEqual([n(0), n(1)]);
  });

  test("of a put, a delete or a get behind the first is refused, and nothing is written", async () => {
    const on = await session(storeOf(numbered(1)));
    for (const statement of ["put n:new v", `delete ${n(0)}`, `get ${n(0)}`, "scan n:"]) {
      expect(await refusedRun(on, statement, { limit: 50, offset: 1 })).toEqual({
        kind: "refused-before-send",
        outcome: "not-sent",
        message: "Only prefix and range answer in pages. Run this command without an offset.",
      });
    }
    expect((await query(on.provider, on.handle, "prefix n:")).rows).toEqual([{ key: n(0), value: "v" }]);
  });

  test("whose prefix or range the library cannot read is refused in its words", async () => {
    const on = await session(storeOf([]));
    const page = { limit: 50, offset: 0 };
    const lone = (what: string) =>
      `libredb: ${what} "\\ud800" contains a lone surrogate and cannot round-trip through UTF-8`;
    for (const [statement, kind, message] of [
      ["prefix \ud800", "query", lone("prefix")],
      ["range \ud800 z", "query", lone("range start")],
      ["range a \ud800", "query", lone("range end")],
      ["prefix ''", "database", "libredb: prefix has no finite upper bound (empty or all-0xFF)"],
    ] as const) {
      expect(await refusedRun(on, statement, page)).toEqual({ kind, message });
    }
  });
});

describe("the rows at the edge of a part and of a prefix", () => {
  test("a part goes on with the very next key, also where that is the last one and a zero byte", async () => {
    const file = storeOf([
      ["n:1", "v".repeat(MIB - 1)],
      ["n:1\0", "a"],
      ["n:2", "b"],
    ]);
    const { source } = await run(await session(file), "prefix n:");
    expect((await rest(source)).map(keysOf)).toEqual([["n:1"], ["n:1\0", "n:2"]]);
  });

  test("a prefix holds every key that begins with it, whatever character follows", async () => {
    const file = storeOf([
      ["n:", "a"],
      ["n:\uffff", "b"],
      ["n:\u{1F600}", "c"],
      ["n;", "d"],
    ]);
    const { source } = await run(await session(file), "prefix n:");
    expect(await restOfKeys(source)).toEqual(["n:", "n:\uffff", "n:\u{1F600}"]);
  });
});

describe("the overview's count of tables", () => {
  test("says what it was counted from where the scan stopped, and nothing where it did not", async () => {
    const overviewOf = async (count: number, name: string) => {
      const { provider, handle } = await session(
        storeOf(numbered(count).map(([, value], i) => [`k${i}${name}`, value])),
      );
      const answer = await provider.monitoring?.panel?.(handle, { panel: "overview" }, callContext());
      if (answer === undefined || !("overview" in answer)) throw new Error("no overview");
      return [answer.overview.tableCount, answer.overview.tableCountSampledFrom];
    };
    expect(await overviewOf(50, "")).toEqual([50, undefined]);
    expect(await overviewOf(10_001, "")).toEqual([10_000, "the first 10,000 keys of a bounded key scan"]);
    expect(await overviewOf(5, "n".repeat(MIB))).toEqual([3, "the first 3 keys of a bounded key scan"]);
  });
});

describe("a page of more than 1 MiB", () => {
  test("is read in parts: no key comes twice, and a later part shows what was written behind the one before it", async () => {
    const on = await session(storeOf(numbered(3_000, "v".repeat(1_000))));
    const { source } = await run(on, "prefix n:", { limit: 3_000, offset: 0 });
    expect(source.rowCount).toBeUndefined();
    const part = await pull(source);
    const first = keysOf(part);
    const last = first.length - 1;
    expect(part.done).toBe(false);
    expect(first).toEqual(numbered(first.length).map(([key]) => key));
    // About 1 MiB of rows of 1,006 characters.
    expect(first.length).toBe(Math.ceil(MIB / 1_006));

    await run(on, `delete ${n(0)}`);
    await run(on, `put ${n(last - 1)}+ before`);
    await run(on, `delete ${n(last)}`);
    await run(on, `put ${n(last)}+ behind`);
    await run(on, `delete ${n(last + 1)}`);
    const behind = numbered(3_000).map(([key]) => key);
    expect(await restOfKeys(source)).toEqual([`${n(last)}+`, ...behind.slice(last + 2)]);
  });

  test("ends at its limit, in whichever part that is", async () => {
    const on = await session(storeOf(numbered(3_000, "v".repeat(1_000))));
    const { answer, source } = await run(on, "prefix n:", { limit: 1_500, offset: 700 });
    expect(answer.pageApplied).toBe(true);
    expect(await restOfKeys(source)).toEqual(
      numbered(2_200)
        .map(([key]) => key)
        .slice(700),
    );
  });

  test("that reaches its limit with the row that fills a part ends there, without a part that is empty", async () => {
    const on = await session(storeOf(numbered(3_000, "v".repeat(1_000))));
    const { source } = await run(on, "prefix n:", { limit: Math.ceil(MIB / 1_006), offset: 0 });
    expect(source.rowCount).toBe(Math.ceil(MIB / 1_006));
    expect((await pull(source)).done).toBe(true);
  });

  test("is refused as closed where its session was closed between two parts", async () => {
    const { provider, handle } = await opened(storeOf(numbered(3_000, "v".repeat(1_000))));
    const { source } = await run({ provider, handle }, "prefix n:");
    await pull(source);
    await provider.close(handle, callContext());
    expect(refusalOf(await rejection(pull(source)))).toEqual({
      kind: "connection",
      message: "The LibreDB session is closed",
    });
  });
});

describe("a large value", () => {
  /** What follows a row that filled its part, where no key is left behind it. */
  const END = { rows: [], done: true };

  /** A JSON document of `size` bytes, some of its characters of three. */
  const json = (size: number): string => {
    const head = `{"text":"${"\u20ac".repeat(10)}`;
    return `${head}${"x".repeat(size - Buffer.byteLength(head) - 2)}"}`;
  };

  test("is laid out up to 1 MiB, shown as it is stored above, and announced to Studio from 1 MiB on", async () => {
    const [laidOut, stored] = [json(MIB), json(MIB + 1)];
    const on = await session(storeOf([["l:1", '{"a":1}'], ["l:2", laidOut], ["l:3", stored]])); // prettier-ignore
    const shown = [`{\n  "a": 1\n}`, JSON.stringify(JSON.parse(laidOut), null, 2), stored];
    for (const [i, value] of shown.entries()) {
      expect((await query(on.provider, on.handle, `get l:${i + 1}`)).rows).toEqual([{ key: `l:${i + 1}`, value }]);
    }
    const { source } = await run(on, "prefix l:", { limit: 3, offset: 0 });
    expect(await rest(source)).toEqual([
      { rows: [["l:1", shown[0]]], done: false, nextRowBytes: MIB },
      { rows: [["l:2", shown[1]]], done: false, nextRowBytes: MIB + 1 },
      { rows: [["l:3", shown[2]]], done: true },
    ]);
  });

  test("that is deleted once Studio was told its size leaves its place to the next, told with its own size", async () => {
    const [two, three] = [json(2 * MIB), json(3 * MIB)];
    const page = { limit: 50, offset: 0 };
    const entries: [string, string][] = [["l:1", "a"], ["l:2", two], ["l:3", three]]; // prettier-ignore

    const behindRow = await session(storeOf(entries));
    const { source } = await run(behindRow, "prefix l:", page);
    expect(await pull(source)).toEqual({ rows: [["l:1", "a"]], done: false, nextRowBytes: 2 * MIB });
    await run(behindRow, "delete l:2");
    expect(await rest(source)).toEqual([
      { rows: [], done: false, nextRowBytes: 3 * MIB },
      { rows: [["l:3", three]], done: false },
      END,
    ]);

    // Studio takes no second batch without a row, so here the larger row comes itself.
    const first = await session(storeOf(entries.slice(1)));
    const alone = (await run(first, "prefix l:", page)).source;
    expect(await pull(alone)).toEqual({ rows: [], done: false, nextRowBytes: 2 * MIB });
    await run(first, "delete l:2");
    expect(await rest(alone)).toEqual([{ rows: [["l:3", three]], done: false }, END]);

    // A small row takes the place, and the large one behind it is told again.
    const small = await session(storeOf([["l:2", two], ["l:3", "b"], ["l:4", two]])); // prettier-ignore
    const again = (await run(small, "prefix l:", page)).source;
    await pull(again);
    await run(small, "delete l:2");
    expect(await rest(again)).toEqual([
      { rows: [["l:3", "b"]], done: false, nextRowBytes: 2 * MIB },
      { rows: [["l:4", two]], done: false },
      END,
    ]);
  });

  test("of more than 32 MiB is refused by name, and a page that leaves it out is not", async () => {
    const on = await session(storeOf([["l:1", "a"], ["l:2", "x".repeat(34_000_000)], ["l:3", "c"]])); // prettier-ignore
    const refusal = {
      kind: "query",
      message:
        "The value of l:2 is 32.42 MB, more than the 32 MB that one page of Studio has room for. A range that ends at this key, or starts behind it, shows the others.",
    };
    const page = (limit: number, offset = 0): PageBound => ({ limit, offset });
    expect(await refusedRun(on, "get l:2")).toEqual(refusal);
    expect(await refusedRun(on, "prefix l:", page(2))).toEqual(refusal);
    expect(await refusedRun(on, "range l:2 l:3", page(2))).toEqual(refusal);
    expect(await restOfKeys((await run(on, "prefix l:", page(1))).source)).toEqual(["l:1"]);
    expect(await restOfKeys((await run(on, "prefix l:", page(50, 2))).source)).toEqual(["l:3"]);
    expect(await restOfKeys((await run(on, "range l:1 l:2", page(50))).source)).toEqual(["l:1"]);
    expect(await restOfKeys((await run(on, "range l:2+ l:9", page(50))).source)).toEqual(["l:3"]);
  });

  test("behind the first part of a page is refused the same way", async () => {
    // The first row fills its part, so the answer has begun before the value is met.
    const file = storeOf([["l:1", "v".repeat(MIB - 1)], ["l:2", "x".repeat(34_000_000)]]); // prettier-ignore
    const { source } = await run(await session(file), "prefix l:");
    expect(keysOf(await pull(source))).toEqual(["l:1"]);
    const refused = refusalOf(await rejection(rest(source)));
    expect(refused.kind).toBe("query");
    expect(refused.message).toStartWith("The value of l:2 is 32.42 MB");
  });

  // A store for each key: writing and opening one with 34 MB in it is what takes the time here.
  const K200 = "k".repeat(200);
  test.each([
    ["200 characters is refused with all of it", K200, K200],
    ["201 characters is refused with the first 200", `${K200}k`, `${K200}...`],
    [
      "a surrogate pair at the cut is refused without half of the pair",
      `${"k".repeat(199)}\u{1F600}`,
      `${"k".repeat(199)}...`,
    ],
  ])("under a key of %s", async (_shape, key, named) => {
    const on = await session(storeOf([[key, "x".repeat(34_000_000)]]));
    expect((await refusedRun(on, `get ${key}`)).message).toStartWith(`The value of ${named} is 32.42 MB`);
  });
});

describe("the agent's read", () => {
  /** The refusal of the agent's read of `statement`, and the most bytes that were made a text of at once for it. */
  async function refusedRead(file: string, statement: string, budget: { maxRows: number; maxBytes: number }) {
    const { provider, handle }: { provider: ProviderImpl<ServedHandle>; handle: ServedHandle } = await session(
      file,
      AGENT_STATEMENTS,
    );
    const decode = spyOn(TextDecoder.prototype, "decode");
    try {
      const refusal = refusalOf(await rejection(readOnly(provider, handle, statement, budget)));
      return { refusal, decoded: Math.max(0, ...decode.mock.calls.map(([bytes]) => bytes?.byteLength ?? 0)) };
    } finally {
      decode.mockRestore();
    }
  }

  test("makes nothing of the value behind its budget of rows", async () => {
    const file = storeOf([["l:1", "a"], ["l:2", "b"], ["l:3", "x".repeat(MIB / 2)]]); // prettier-ignore
    const { refusal, decoded } = await refusedRead(file, "prefix l:", { maxRows: 2, maxBytes: 64 * MIB });
    expect(refusal.kind).toBe("row-budget-refusal");
    expect(decoded).toBeLessThan(100);
  });

  test("refuses a large value by its size, before it makes a text of it", async () => {
    const file = storeOf([["l:1", "x".repeat(2 * MIB)]]);
    for (const statement of ["get l:1", "prefix l:", "range l:1 l:2"]) {
      const { refusal, decoded } = await refusedRead(file, statement, { maxRows: 10, maxBytes: MIB });
      expect(refusal).toEqual({
        kind: "byte-budget-refusal",
        message: "Read-only execution exceeded the byte budget: 2097152 bytes > 1048576 allowed",
      });
      expect(decoded).toBeLessThan(100);
    }
  });

  test("answers a large value that its budget has room for as it is stored", async () => {
    const stored = JSON.stringify({ text: "x".repeat(MIB) });
    const { provider, handle } = await session(storeOf([["l:1", stored]]), AGENT_STATEMENTS);
    const budget = { maxRows: 10, maxBytes: 2 * MIB };
    for (const statement of ["get l:1", "prefix l:"]) {
      expect((await readOnly(provider, handle, statement, budget)).rows).toEqual([{ key: "l:1", value: stored }]);
    }
  });
});

describe("the scan behind the tree and the tables panel", () => {
  const looks = async (file: string) => {
    const { provider, handle } = await session(file);
    const tree = provider.objects?.tree;
    const panel = provider.monitoring?.panel;
    if (tree === undefined || panel === undefined) throw new Error("the tree and the panels are not served");
    return {
      count: () => tree(handle, { action: "count", container: [] }, callContext()),
      describeMany: () => tree(handle, { action: "describeMany", container: [], kind: "keyspace" }, callContext()),
      describe: () => tree(handle, { action: "describe", path: ["absent"], kind: "keyspace" }, callContext()),
      tables: () => panel(handle, { panel: "tables" }, callContext()),
    };
  };
  const NONE = { table: { count: 0 }, collection: { count: 0 } };

  test("stops before the name that brings the names above 4 MiB, and says after how many keys", async () => {
    // 41 names of 100,000 characters fit into 4,194,304, and 42 do not.
    const look = await looks(storeOf(Array.from({ length: 45 }, (_, i) => [String(i).padStart(100_000, "0"), "v"])));
    expect(await look.count()).toEqual({
      counts: { ...NONE, keyspace: { count: 41, sampledFrom: "the first 41 keys of a bounded key scan" } },
    });
    expect(await look.describeMany()).toMatchObject({
      truncated: { limit: 41, reason: "the key walk stopped at the first 41 keys of a bounded key scan" },
    });
    expect(refusalOf(await rejection(look.describe()))).toEqual({
      kind: "query",
      message: 'LibreDB holds no "keyspace" named "absent" (the catalog and a 41-key scan were read)',
    });
    expect(refusalOf(await rejection(look.tables()))).toEqual({
      kind: "query",
      message:
        "LibreDB keeps no row counter, so this panel counts each namespace's keys - and that scan stops at 4 MB of names, which this database exceeds. Every count would be short by an unknown amount, so none is reported. The namespaces themselves are in the schema tree.",
    });
  });

  test("is whole with names of exactly 4 MiB, and counts a name once however many keys it has", async () => {
    const names = ["a", "b", "c", "d"].map((letter) => letter.repeat(MIB));
    const whole = await looks(storeOf(names.map((name) => [name, "v"])));
    expect(await whole.count()).toEqual({ counts: { ...NONE, keyspace: { count: 4 } } });
    const oneMore = await looks(storeOf([...names, "e"].map((name) => [name, "v"])));
    expect(await oneMore.count()).toMatchObject({
      counts: { keyspace: { count: 4, sampledFrom: expect.any(String) } },
    });
    const shared = await looks(storeOf(Array.from({ length: 10 }, (_, i) => [`${"a".repeat(MIB)}:${i}`, "v"])));
    expect(await shared.count()).toEqual({ counts: { ...NONE, keyspace: { count: 1 } } });
  });

  test("says what it said where it stops at 10,000 keys", async () => {
    const look = await looks(storeOf(Array.from({ length: 10_001 }, (_, i) => [`k:${i}`, "v"])));
    expect(await look.count()).toEqual({
      counts: { ...NONE, keyspace: { count: 1, sampledFrom: "the first 10,000 keys of a bounded key scan" } },
    });
    expect(refusalOf(await rejection(look.describe())).message).toEndWith(
      "(the catalog and a 10,000-key scan were read)",
    );
    expect(refusalOf(await rejection(look.tables())).message).toContain(
      "that scan stops at 10,000 keys, which this database exceeds",
    );
  });
});
