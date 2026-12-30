/** That a read goes on behind the last record it read, whatever others delete and add before that place. */
import { describe, expect, test } from "bun:test";
import { firstOfMany, firstPoint, type Part, type Point, readPart } from "../../src/follow";
import { idAt, numbered, type PagedCollection, pagedCollection, type StoredRecord } from "../helpers/paged-collection";

const LOST = "Records were deleted or moved faster than this read can follow. Run it again, or read by ids or a where.";
const place = { database: "d", id: "i" };
const ids = ({ rows }: Part) => rows.map((row) => row.get("id") as string);
const upTo = (from: number, to: number) => Array.from({ length: to - from }, (_, at) => idAt(from + at));
const without = (records: readonly StoredRecord[], from: number, to: number) =>
  records.filter((_, at) => at < from || at >= to);

const inputOf = ({ send }: PagedCollection) => ({
  send,
  place,
  filter: { where: { k: 1 } },
  include: new Set(["metadatas"]),
});
const reading =
  (collection: PagedCollection) =>
  (point: Point = firstPoint(0), count = 250) =>
    readPart(inputOf(collection), point, count);
const isLook = ({ include }: { readonly include?: unknown }) => (include as string[]).length === 0;

/** Every id read to the end, with `change` made after the first `parts` parts. */
async function readAll(
  collection: PagedCollection,
  parts: number,
  change: () => void,
  { first = 0, count = 250 } = {},
): Promise<string[]> {
  const read = reading(collection);
  const found: string[] = [];
  let next: Point | undefined = await firstOfMany(inputOf(collection), first);
  for (let part = 0; next !== undefined; part += 1) {
    if (part === parts) change();
    // oxlint-disable-next-line no-await-in-loop -- each part starts where the one before it ended.
    const answer: Part = await read(next, count);
    found.push(...ids(answer));
    next = answer.next;
  }
  return found;
}

test("each part after the first is followed by a look at the ids before its place and at it", async () => {
  const collection = pagedCollection(numbered(2_100));
  expect(await readAll(collection, 99, () => undefined)).toEqual(upTo(0, 2_100));
  const part = { where: { k: 1 }, include: ["metadatas"], limit: 250 };
  const look = { where: { k: 1 }, include: [] };
  expect(collection.bodies().slice(0, 5)).toEqual([
    { ...part, offset: 0 },
    { ...part, offset: 250 },
    { ...look, limit: 251, offset: 0 },
    { ...part, offset: 500 },
    { ...look, limit: 300, offset: 201 },
  ]);
  // A hosted server answers no more than 300 to one request.
  expect(Math.max(...collection.bodies().map(({ limit }) => limit as number))).toBe(300);
  expect(collection.bodies().slice(-2)).toEqual([
    { ...part, offset: 2_000 },
    { ...look, limit: 300, offset: 1_701 },
  ]);
});

test("a part with fewer records than were asked for is the end, and a full one is not", async () => {
  expect((await reading(pagedCollection(numbered(249)))()).next).toBeUndefined();
  expect((await reading(pagedCollection([]))()).rows).toEqual([]);
  const read = reading(pagedCollection(numbered(250)));
  const { next } = await read();
  expect(next?.offset).toBe(250);
  expect(await read(next)).toMatchObject({ rows: [], next: undefined });
});

test("a part weighs its answer and the ids that are kept for the next place, long ones too", async () => {
  const weightOf = async (characters: number, count: number) => {
    const id = (at: number) => `${at}`.padStart(characters, "x");
    const collection = pagedCollection(numbered(count, (at) => ({ id: id(at) })));
    const read = reading(collection);
    let part = await read();
    // oxlint-disable-next-line no-await-in-loop -- each part starts where the one before it ended.
    for (let at = 0; at < 3; at += 1) part = await read(part.next);
    return part;
  };
  const [short, long] = [await weightOf(10, 2_000), await weightOf(1_000, 2_000)];
  expect(short.next?.before).toHaveLength(1_000);
  // Two bytes for each of the 990 characters more, in 1,000 ids, beside the answer's own.
  expect(long.weight - short.weight).toBeGreaterThan(2 * 990 * 1_000);
  // A server bounds no id, so the characters kept are bounded too.
  const huge = await weightOf(16_000, 1_000);
  expect(huge.next?.before).toHaveLength(Math.floor((8 * 1_048_576) / 16_000));
});

test("the last 10,000 ids are kept, and no more", async () => {
  const read = reading(pagedCollection(numbered(11_000)));
  let part = await read();
  // oxlint-disable-next-line no-await-in-loop -- each part starts where the one before it ended.
  for (let at = 1; at < 42; at += 1) part = await read(part.next);
  expect(part.next).toMatchObject({ offset: 10_500, before: upTo(500, 10_500) });
});

test("the next part starts behind this one, whatever was deleted in it before the look", async () => {
  const collection = pagedCollection(["a", "b", "c", "x", "y", "z", "n", "m", "after"].map((id) => ({ id })));
  collection.before = (at) => {
    if (at === 1) collection.records = collection.records.filter(({ id }) => id !== "a" && id !== "y");
  };
  // x, y and z were read, deleted and added again.
  const { next, rows } = await reading(collection)(
    { offset: 3, before: ["x", "y", "z", "a", "b", "c"], whole: true },
    5,
  );
  expect(rows.map((row) => row.get("id"))).toEqual(["n", "m"]);
  expect(collection.records[next?.offset ?? 0]?.id).toBe("after");
});

describe("while others delete and add", () => {
  const all = numbered(1_000);

  test.each<[string, (records: readonly StoredRecord[]) => readonly StoredRecord[], string[]]>([
    ["three records before the place", (records) => without(records, 0, 3), upTo(0, 1_000)],
    ["298 records before the place", (records) => without(records, 0, 298), upTo(0, 1_000)],
    ["the last hundred of the part", (records) => without(records, 400, 500), upTo(0, 1_000)],
    ["the record read last", (records) => without(records, 499, 500), upTo(0, 1_000)],
    [
      "records on both sides of the place",
      (records) => without(records, 450, 550),
      [...upTo(0, 500), ...upTo(550, 1_000)],
    ],
    [
      "the last one, which is added again and was read",
      (records) => [...without(records, 499, 500), records[499] as StoredRecord],
      upTo(0, 1_000),
    ],
    ["everything behind the place", (records) => records.slice(0, 500), upTo(0, 500)],
    ["nothing, and new ones come at the end", (records) => [...records, { id: "new" }], [...upTo(0, 1_000), "new"]],
  ])("%s: none is passed over and none comes twice", async (_what, change, expected) => {
    const collection = pagedCollection(all);
    const read = await readAll(collection, 2, () => {
      collection.records = change(collection.records);
    });
    expect(read).toEqual(expected);
  });

  test.each([
    [1_000, 3, 298],
    [1_500, 4, 200],
    [3_000, 8, 298],
  ])(
    "of %d records, after %d parts %d are added again: the others are not passed over",
    async (count, parts, again) => {
      const collection = pagedCollection(numbered(count));
      const read = await readAll(collection, parts, () => {
        collection.records = [...collection.records.slice(again), ...collection.records.slice(0, again)];
      });
      expect(read).toEqual(upTo(0, count));
    },
  );

  test("the record read last comes to stand at its old number: the one before it is not passed over", async () => {
    const collection = pagedCollection(numbered(3));
    const [first, second, third] = collection.records as [StoredRecord, StoredRecord, StoredRecord];
    const change = () => {
      collection.records = [third, second];
    };
    expect(await readAll(collection, 1, change, { count: 2 })).toEqual([first.id, second.id, third.id]);
  });

  test("a record that enters the filter hides no other one from the look", async () => {
    // As the part is read, one before its place was deleted; as the look is made, another one has entered there.
    const collection = pagedCollection(numbered(6));
    const change = () => {
      const at = collection.requests.length;
      collection.before = (now) => {
        if (now === at) collection.records = without(collection.records, 0, 1);
        if (now === at + 1) collection.records = [{ id: "entered" }, ...collection.records];
      };
    };
    expect((await readAll(collection, 1, change, { count: 3 })).filter((id) => id !== "entered")).toEqual(upTo(0, 6));
  });

  test("ids are remembered over many parts whose places move", async () => {
    const collection = pagedCollection(numbered(9_000));
    const touched = new Set<string>();
    const read = await readAll(collection, 4, () => {
      collection.before = () => {
        const { records } = collection;
        // One in five requests: 60 that were read go, and every second of them comes again.
        if (collection.requests.length % 5 !== 0) return;
        const gone = records.slice(0, 60);
        for (const { id } of gone) touched.add(id);
        collection.records = [...records.slice(60), ...gone.filter((_, at) => at % 2 === 0)];
      };
    });
    const stayed = (id: string) => !touched.has(id);
    expect(touched.size).toBeGreaterThan(500);
    expect(read.filter(stayed)).toEqual(upTo(0, 9_000).filter(stayed));
  });

  test("the ids of records that stay are kept while the place goes back to them", async () => {
    const collection = pagedCollection(numbered(8_000));
    const touched = new Set<string>();
    let looks = 0;
    const change = () => {
      collection.before = () => {
        if (!isLook(collection.bodies().at(-1) ?? {})) return;
        looks += 1;
        // Far more is deleted than is read, until the place is near the first 1,000 records, which stay. Every second
        // look finds the place again.
        if (looks > 40 || looks % 2 === 0) return;
        for (const { id } of collection.records.slice(1_000, 1_290)) touched.add(id);
        collection.records = without(collection.records, 1_000, 1_290);
      };
    };
    const read = await readAll(collection, 120, change, { count: 50 });
    const stayed = (id: string) => !touched.has(id);
    expect(touched.size).toBe(20 * 290);
    expect(read.filter(stayed)).toEqual(upTo(0, 8_000).filter(stayed));
  });

  test("a record that enters the filter before the place brings no other one a second time", async () => {
    // Behind more records than are kept.
    const collection = pagedCollection(numbered(12_000));
    const read = await readAll(collection, 44, () => {
      const { records } = collection;
      collection.records = [...records.slice(0, 10_750), { id: "entered" }, ...records.slice(10_750)];
    });
    expect(read.filter((id) => id !== "entered")).toEqual(upTo(0, 12_000));
  });

  test("the records the text leaves out are not taken for read ones", async () => {
    const collection = pagedCollection(all);
    const read = await readAll(
      collection,
      1,
      () => {
        collection.records = without(collection.records, 0, 10);
      },
      { first: 100 },
    );
    expect(read).toEqual(upTo(100, 1_000));
    // Nor where the first records that were read are gone with some of those before them.
    const more = pagedCollection(all);
    const change = () => {
      more.records = without(more.records, 50, 300);
    };
    expect(await readAll(more, 1, change, { first: 100 })).toEqual(upTo(100, 1_000));
  });

  test("an offset at or past the end is an empty read", async () => {
    for (const first of [1_000, 5_000]) {
      // oxlint-disable-next-line no-await-in-loop -- one read at a time, so a failure names its own.
      expect(await readAll(pagedCollection(all), 9, () => undefined, { first })).toEqual([]);
    }
  });

  test.each([1, 4, 5])(
    "a collection that is emptied after %d parts of 50 records is read to its end",
    async (parts) => {
      const collection = pagedCollection(numbered(600));
      const change = () => {
        collection.records = [];
      };
      expect(await readAll(collection, parts, change, { count: 50 })).toEqual(upTo(0, parts * 50));
    },
  );

  test("a collection that is emptied between a part and its look, within its first 299 records, is read to its end", async () => {
    const collection = pagedCollection(numbered(600));
    const change = () => {
      const now = collection.requests.length;
      collection.before = (request) => {
        if (request === now + 1) collection.records = [];
      };
    };
    expect(await readAll(collection, 4, change, { count: 50 })).toEqual(upTo(0, 250));
  });

  test.each([250, 275, 299])(
    "a server that answers %d ids where 300 are asked for is asked for the rest, and the read ends",
    async (most) => {
      const collection = pagedCollection(numbered(1_000), { mostRecords: most });
      collection.before = (at) => {
        if (at > 100) throw new Error("the read goes on and on");
      };
      expect(await readAll(collection, 99, () => undefined)).toEqual(upTo(0, 1_000));
    },
  );

  test("a place that moves between a short answer and the rest of it passes over no record", async () => {
    const collection = pagedCollection(numbered(1_000), { mostRecords: 275 });
    const change = () => {
      const now = collection.requests.length;
      collection.before = (at) => {
        if (at > 100) throw new Error("the read goes on and on");
        // Ahead of the part, and between its look and the rest of that look.
        if (at === now) collection.records = without(collection.records, 0, 10);
        if (at === now + 2) collection.records = without(collection.records, 0, 50);
      };
    };
    expect(await readAll(collection, 2, change)).toEqual(upTo(0, 1_000));
  });

  test.each([250, 299, 300])("a read that has all of a collection of %d records ends", async (count) => {
    const collection = pagedCollection(numbered(count));
    expect(await readAll(collection, 99, () => undefined, { count: 50 })).toEqual(upTo(0, count));
  });

  test("where no record that was read is left to tell the place, the read ends with an error", async () => {
    for (const deleted of [299, 3_000, 6_000]) {
      const far = pagedCollection(numbered(6_000));
      const change = () => {
        far.records = without(far.records, 0, deleted);
      };
      // oxlint-disable-next-line no-await-in-loop -- one read at a time, so a failure names its own.
      await expect(readAll(far, 12, change)).rejects.toMatchObject({ kind: "query", message: LOST });
    }
    // Of the records a text leaves out only the last 299 are known.
    const skipped = pagedCollection(numbered(4_000));
    const change = () => {
      skipped.records = without(skipped.records, 1_701, 2_250);
    };
    await expect(readAll(skipped, 1, change, { first: 2_000 })).rejects.toThrow(LOST);
  });

  test("a look behind the last record of a list that became shorter ends the read with the error", async () => {
    const collection = pagedCollection(numbered(3_200));
    const read = readAll(collection, 12, () => {
      const at = collection.requests.length;
      collection.before = (now) => {
        if (now === at || now === at + 1) collection.records = without(collection.records, 0, 1_000);
      };
    });
    await expect(read).rejects.toThrow(LOST);
  });

  test("a record the text leaves out and that is not known is not shown once the numbers fall that far", async () => {
    const collection = pagedCollection(numbered(4_000));
    const read = readAll(
      collection,
      1,
      () => {
        collection.records = without(collection.records, 100, 350);
        collection.before = (at) => {
          // Once the place was found again: the first 100 records are all there is before it then.
          if (at === 6) collection.records = without(collection.records, 100, 170);
        };
      },
      { first: 400, count: 10 },
    );
    await expect(read).rejects.toThrow(LOST);
  });

  test("ids too large for one answer end the read once it needs them", async () => {
    const long = (at: number) => ({ id: `${at}${"x".repeat(100)}` });
    const collection = pagedCollection(
      Array.from({ length: 600 }, (_, at) => long(at)),
      { mostCharacters: 30_000 },
    );
    await expect(readAll(collection, 9, () => undefined)).rejects.toThrow(LOST);
    const skipping = pagedCollection(collection.records, { mostCharacters: 20_000 });
    const [last] = collection.records.slice(-1) as [StoredRecord];
    expect(await readAll(skipping, 9, () => undefined, { first: 599 })).toEqual([last.id]);
  });

  test("a place that is another one by each look is given up after the fifth try", async () => {
    const collection = pagedCollection(numbered(3_000));
    const read = readAll(collection, 4, () => {
      collection.before = () => {
        // Between each look and the part that is asked for by it.
        if (isLook(collection.bodies().at(-1) ?? {})) collection.records = without(collection.records, 0, 1);
      };
    });
    await expect(read).rejects.toThrow(LOST);
    expect(collection.bodies().filter((body) => !isLook(body))).toHaveLength(4 + 6);
  });

  test("a writer beside every request leaves out no record that stays", async () => {
    const stays = (id: string) => Number(id.slice(1)) % 7 !== 0;
    const collection = pagedCollection(numbered(5_000));
    let fresh = 5_000;
    const read = await readAll(collection, 1, () => {
      collection.before = (at) => {
        // One in three requests deletes a few records from the start on, and adds one of them again.
        if (at % 3 !== 0) return;
        const gone = collection.records.filter(({ id }) => !stays(id)).slice(0, 5);
        const names = new Set(gone.map(({ id }) => id));
        fresh += 1;
        collection.records = [
          ...collection.records.filter(({ id }) => !names.has(id)),
          ...gone.slice(0, 1),
          { id: idAt(fresh * 7) },
        ];
      };
    });
    const expected = upTo(0, 5_000).filter(stays);
    expect(read.filter(stays)).toEqual(expected);
  });
});
