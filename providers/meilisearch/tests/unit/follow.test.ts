/**
 * A read of documents while other clients write: no document that nobody touched is left out or shown twice, whatever
 * is deleted and added between two parts, and a read that cannot tell ends with a sentence that says so.
 */
import { describe, expect, test } from "bun:test";
import type { JsonObject } from "../../src/answer";
import { followingReader, type KeptIds } from "../../src/follow";
import type { Reader } from "../../src/pages";
import { numbered, type PagedIndex, pagedIndex, type Stored } from "../helpers/paged-index";

interface Options {
  readonly offset?: number;
  readonly body?: JsonObject;
  readonly key?: string;
  readonly kept?: KeptIds;
}

const readerOf = (index: PagedIndex, { offset = 0, body = {}, key = "id", kept }: Options = {}): Reader =>
  followingReader(index.send, { index: "i", key, updatedAt: "write 1", body }, offset, kept);

const idsOf = (rows: readonly JsonObject[]) => rows.map(({ id }) => id as number);

/** Reads to the end, with `between` run behind each part. */
async function readAll(
  reader: Reader,
  count: number,
  between: (last: number | undefined) => void = () => {},
): Promise<number[]> {
  const found: number[] = [];
  for (let parts = 0; !reader.ended; parts += 1) {
    if (parts > 1_000) throw new Error("the read has no end");
    // oxlint-disable-next-line no-await-in-loop -- each part goes on from the one before it.
    const { rows } = await reader.next(count, false);
    found.push(...idsOf(rows));
    if (!reader.ended) between(found.at(-1));
  }
  return found;
}

describe("an index nobody writes to", () => {
  test("is read in its order, each part behind the other, with one question whether it was written to", async () => {
    const index = pagedIndex(numbered(1_250));
    expect(await readAll(readerOf(index), 500)).toEqual(numbered(1_250).map(({ id }) => id));
    expect(index.bodies()).toEqual([
      { offset: 0, limit: 500 },
      { offset: 500, limit: 500 },
      { offset: 1_000, limit: 500 },
    ]);
    expect(index.requests.map(({ route }) => route)).toEqual(["fetch", "index", "fetch", "index", "fetch", "index"]);
  });

  test("a text's own offset is where it starts, and what stands before it is no part of it", async () => {
    const index = pagedIndex(numbered(3_000));
    const found = await readAll(readerOf(index, { offset: 1_500 }), 500);
    expect([found.length, found[0], found.at(-1)]).toEqual([1_500, 1_500, 2_999]);
    expect(index.bodies()[0]).toEqual({ fields: ["id"], offset: 0, limit: 1_500 });
    // One part has no part to tell its documents from.
    const single = pagedIndex(numbered(3_000));
    await readerOf(single, { offset: 1_500 }).next(10, true);
    expect(single.requests).toHaveLength(1);
  });

  test("the primary key is asked for beside the fields, and is no field of a row then", async () => {
    const of = async (
      fields: unknown,
      key = "id",
      documents: readonly JsonObject[] = [{ id: 1, a: { b: 1, c: 2 } }],
    ) => {
      const index = pagedIndex(documents as readonly Stored[]);
      const { rows } = await readerOf(index, { body: { fields }, key }).next(5, false);
      return [index.bodies()[0]?.fields, rows];
    };
    expect(await of(["a"])).toEqual([["a", "id"], [{ a: { b: 1, c: 2 } }]]);
    expect(await of(["id"])).toEqual([["id"], [{ id: 1 }]]);
    expect(await of(["a.c"], "a.b")).toEqual([["a.c", "a.b"], [{ a: { c: 2 } }]]);
    expect(await of(["a"], "a.b")).toEqual([["a"], [{ a: { b: 1, c: 2 } }]]);
    expect(await of(["id"], "a.b")).toEqual([["id", "a.b"], [{ id: 1 }]]);
    expect(await of(["t"], "a.b", [{ id: 1, "a.b": 5, a: 1, t: 1 }])).toEqual([["t", "a.b"], [{ t: 1 }]]);
    // What is no list of names is the server's to refuse.
    expect((await of("a"))[0]).toBe("a");
  });

  test("a document without an id is no answer of an index", async () => {
    const index = pagedIndex([{ id: "a b" } as never]);
    await expect(readerOf(index).next(5, false)).rejects.toThrow("not one of Meilisearch");
  });
});

/** A number below `below`, the same ones for the same seed. */
function randomFrom(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((state / 2_147_483_648) * below);
  };
}

interface Writer {
  readonly index: PagedIndex;
  readonly random: (below: number) => number;
  /** Names a document as one the writer touches. */
  readonly touch: (id: number) => number;
  readonly last: number | undefined;
  readonly count: number;
}

const made = ({ random }: Writer, id: number): Stored => ({ id, g: random(3), n: 1 });
/** Some documents, the one that was read last among them. */
const some = ({ random, touch, last, count }: Writer, most: number): number[] => {
  const ids = Array.from({ length: 1 + random(most) }, () => touch(random(count)));
  return last === undefined ? ids : [...new Set([...ids, touch(last)])];
};

const WRITERS: Readonly<Record<string, (writer: Writer) => void>> = {
  deletes: (writer) => writer.index.remove(some(writer, 200)),
  "deletes and adds again": (writer) => {
    const ids = some(writer, 200);
    writer.index.remove(ids);
    writer.index.add(ids.filter(() => writer.random(3) > 0).map((id) => made(writer, id)));
  },
  "changes what a filter and a sort read": (writer) =>
    writer.index.add(some(writer, 90).map((id) => ({ id, n: writer.random(2), g: writer.random(3) }))),
  "adds new documents": (writer) => {
    writer.index.remove(some(writer, 50));
    writer.index.add(Array.from({ length: writer.random(60) }, () => made(writer, 100_000 + writer.random(1_000_000))));
  },
  "deletes many": (writer) => {
    const ids = some(writer, 700);
    writer.index.remove(ids);
    writer.index.add(ids.slice(0, ids.length / 3).map((id) => made(writer, id)));
  },
};

describe("no document that nobody touched is left out or shown twice while another client", () => {
  const COUNT = 2_500;
  const QUERIES: readonly JsonObject[] = [{}, { filter: "n = 1" }, { sort: ["g:asc"] }];

  // 120 rounds for each writer, 30 to a test, since a slow machine takes about five seconds for all of one writer's.
  const ROUNDS = Object.keys(WRITERS).flatMap((name) => [0, 30, 60, 90].map((first) => [name, first] as const));

  test.each(ROUNDS)("%s, from round %i", async (name, first) => {
    for (let round = first; round < first + 30; round += 1) {
      const random = randomFrom(round + 1);
      const body = QUERIES[round % QUERIES.length] as JsonObject;
      const index = pagedIndex(numbered(COUNT, () => ({ g: random(3), n: 1 })));
      const touched = new Set<number>();
      const touch = (id: number) => (touched.add(id), id);
      const write = (last: number | undefined) => WRITERS[name]?.({ index, random, touch, last, count: COUNT });
      // Also between a part, its look and the read by ids.
      index.before = () => {
        if (random(4) === 0) write(undefined);
      };
      const part = 100 + random(400);
      // oxlint-disable-next-line no-await-in-loop -- one read after the other, each with its own seed.
      const found = await readAll(readerOf(index, { body }), part, write);
      const times = new Map<number, number>();
      for (const id of found) times.set(id, (times.get(id) ?? 0) + 1);
      const wrong = numbered(COUNT).filter(({ id }) => !touched.has(id) && times.get(id) !== 1);
      expect({ round, wrong }).toEqual({ round, wrong: [] });
      // A document that was touched is shown once at most too, since its id is known.
      expect(Math.max(...times.values())).toBe(1);
    }
  });
});

test("a read comes to its end although the index is written to before every request", async () => {
  const index = pagedIndex(numbered(700));
  const reader = readerOf(index);
  await reader.next(500, false);
  index.before = () => index.remove([index.bodies().length]);
  const before = index.bodies().length;
  const found = idsOf((await reader.next(500, false)).rows);
  // The part, and one look at all ids, which shows the index at one time.
  expect(index.bodies().length - before).toBe(2);
  while (!reader.ended) {
    // oxlint-disable-next-line no-await-in-loop -- each part goes on from the one before it.
    found.push(...idsOf((await reader.next(500, false)).rows));
  }
  expect(found.toSorted((left, right) => left - right)).toEqual(
    numbered(700)
      .slice(500)
      .map(({ id }) => id),
  );
});

test("documents that others move behind the last place of a read are found at its end", async () => {
  const index = pagedIndex(numbered(1_250));
  index.before = (at) => {
    // The last part is empty, since those before it are gone, and the look behind it meets their places filled again.
    if (at === 2) index.remove(numbered(300).map(({ id }) => id));
    if (at === 3) index.add(numbered(300).map(({ id }) => ({ id: 5_000 + id })));
  };
  const found = await readAll(readerOf(index), 500);
  expect(new Set(found).size).toBe(found.length);
  expect(found.filter((id) => id < 5_000)).toEqual(numbered(1_250).map(({ id }) => id));
});

test("one write leads to one look, however many parts follow", async () => {
  const index = pagedIndex(numbered(3_000));
  const reader = readerOf(index);
  await reader.next(500, false);
  index.add([{ id: 1 }]);
  await readAll(reader, 500);
  expect(index.bodies().filter(({ fields }) => Array.isArray(fields))).toEqual([
    { fields: ["id"], offset: 0, limit: 1_000 },
  ]);
});

test("a read whose end has more ids than one look takes ends with an error where it was written to", async () => {
  const index = pagedIndex(numbered(90_000));
  const kept = { count: 1_000_000, characters: 100_000_000 };
  const reader = followingReader(index.send, { index: "i", key: "id", updatedAt: "write 1", body: {} }, 0, kept);
  await reader.next(89_900, false);
  index.add(numbered(30_000).map(({ id }) => ({ id: 1_000_000 + id })));
  await expect(reader.next(40_000, false)).rejects.toThrow("so it cannot tell which of them it has shown");
});

test("documents before a text's own offset are no part of it, wherever they move", async () => {
  const index = pagedIndex(numbered(6_000));
  const reader = readerOf(index, { offset: 2_000 });
  const found = idsOf((await reader.next(500, false)).rows);
  index.remove(numbered(1_000).map(({ id }) => id));
  index.remove(
    numbered(2_600)
      .slice(2_400)
      .map(({ id }) => id),
  );
  index.add(numbered(700).map(({ id }) => ({ id })));
  found.push(...(await readAll(reader, 500)));
  const untouched = numbered(6_000).filter(({ id }) => id >= 2_600 || (id >= 2_000 && id < 2_400));
  expect(found.filter((id) => id < 2_400 || id >= 2_600).toSorted((left, right) => left - right)).toEqual(
    untouched.map(({ id }) => id),
  );
});

describe("more documents than the ids that are kept", () => {
  const kept = { count: 1_200, characters: 1_000_000 };

  test("are read to the end where nobody writes, asking no more than others", async () => {
    const index = pagedIndex(numbered(3_000));
    expect(new Set(await readAll(readerOf(index, { kept }), 500)).size).toBe(3_000);
    expect(index.requests).toHaveLength(14);
  });

  test.each([
    ["by their number", kept],
    ["by their length", { count: 1_000_000, characters: 3_500 }],
  ])("end the read where more were deleted and added again than are kept, %s", async (_what, bound) => {
    const index = pagedIndex(numbered(4_000));
    const reader = readerOf(index, { kept: bound });
    const found: number[] = [];
    for (let part = 0; part < 4; part += 1) {
      // oxlint-disable-next-line no-await-in-loop -- each part goes on from the one before it.
      found.push(...idsOf((await reader.next(500, false)).rows));
    }
    // The first documents are read and no longer known, and they come back behind the place of the read.
    const again = found.slice(0, 700);
    index.remove(again);
    index.add([...numbered(700).map(({ id }) => ({ id: 50_000 + id })), ...again.map((id) => ({ id }))]);
    await expect(readAll(reader, 500)).rejects.toThrow("so it cannot tell which of them it has shown");
    expect(new Set(found).size).toBe(found.length);
  });

  test("a later page knows as well that ids were let go", async () => {
    const index = pagedIndex(numbered(4_000));
    const reader = readerOf(index, { kept });
    // oxlint-disable-next-line no-await-in-loop -- each part goes on from the one before it.
    for (let part = 0; part < 4; part += 1) await reader.next(500, false);
    const later = reader.onward(index.send);
    index.add([{ id: 1 }]);
    await expect(later.next(500, false)).rejects.toThrow("so it cannot tell which of them it has shown");
  });

  test("one that came back before ids were let go is not shown twice", async () => {
    const index = pagedIndex(numbered(4_000));
    const reader = readerOf(index, { kept });
    const found = idsOf((await reader.next(500, false)).rows);
    const again = found.slice(0, 100);
    index.remove(again);
    index.add([...numbered(100).map(({ id }) => ({ id: 50_000 + id })), ...again.map((id) => ({ id }))]);
    const rest = async (): Promise<void> => {
      // oxlint-disable-next-line no-await-in-loop -- each part goes on from the one before it.
      while (!reader.ended) found.push(...idsOf((await reader.next(500, false)).rows));
    };
    await expect(rest()).rejects.toThrow("so it cannot tell which of them it has shown");
    expect(new Set(found).size).toBe(found.length);
  });

  test("fewer than are kept are told apart, however often they come back", async () => {
    const index = pagedIndex(numbered(3_000));
    const found = await readAll(readerOf(index), 500, () => {
      const again = numbered(300).map(({ id }) => id);
      index.remove(again);
      index.add([...numbered(300).map(({ id }) => ({ id: 50_000 + id })), ...again.map((id) => ({ id }))]);
    });
    expect(new Set(found).size).toBe(found.length);
    expect(found.filter((id) => id < 3_000)).toHaveLength(3_000);
  });
});

test("a part that fails leaves the read where it was, and a reader that goes on leaves this one alone", async () => {
  const index = pagedIndex(numbered(2_000));
  const reader = readerOf(index);
  await reader.next(500, false);
  index.gate = Promise.reject(new Error("away"));
  await expect(reader.next(500, false)).rejects.toThrow("away");
  const other = reader.onward(index.send);
  expect(idsOf((await other.next(500, false)).rows)[0]).toBe(500);
  expect(idsOf((await other.next(500, false)).rows)[0]).toBe(1_000);
  expect(idsOf((await reader.next(500, false)).rows)[0]).toBe(500);
  expect(other.weight).toBeGreaterThan(reader.weight);
});

test("documents that moved are read in parts of the size that is asked for", async () => {
  const index = pagedIndex(numbered(3_000));
  const reader = readerOf(index, { body: { filter: "n = 1", fields: ["id"] } });
  index.add(numbered(3_000, () => ({ n: 1 })));
  await reader.next(500, false);
  index.remove(numbered(400).map(({ id }) => id));
  const sizes: number[] = [];
  const found: number[] = [];
  while (!reader.ended) {
    // oxlint-disable-next-line no-await-in-loop -- each part goes on from the one before it.
    const { rows } = await reader.next(150, false);
    sizes.push(rows.length);
    found.push(...idsOf(rows));
  }
  expect(Math.max(...sizes)).toBeLessThanOrEqual(150);
  expect(new Set(found)).toEqual(
    new Set(
      numbered(3_000)
        .slice(500)
        .map(({ id }) => id),
    ),
  );
  const byIds = index.bodies().find((body) => "ids" in body);
  expect(byIds).toMatchObject({ filter: "n = 1", fields: ["id"], limit: 150 });
});

test("a text's own offset past what a look reads goes on only while nobody writes", async () => {
  const index = pagedIndex(numbered(111_500));
  const options = { offset: 110_500 };
  expect(await readAll(readerOf(index, options), 500)).toHaveLength(1_000);
  const reader = readerOf(index, options);
  await reader.next(500, false);
  index.add([{ id: 1 }]);
  await expect(reader.next(500, false)).rejects.toThrow("so it cannot tell which of them it has shown");
});

test("what moves behind a look, before the index is asked for its last write, is found by the next one", async () => {
  const index = pagedIndex(numbered(2_000));
  let looked = 0;
  const reader = followingReader(
    async (request) => {
      if (request.route === "index" && index.bodies().at(-1)?.fields !== undefined) {
        looked += 1;
        if (looked === 1) index.remove(numbered(100).map(({ id }) => id));
      }
      return index.send(request);
    },
    { index: "i", key: "id", updatedAt: "write 1", body: {} },
    0,
  );
  const found = await readAll(reader, 500, (last) => {
    if (last === 499) index.add([{ id: 0 }]);
  });
  expect(found.toSorted((left, right) => left - right)).toEqual(numbered(2_000).map(({ id }) => id));
});
