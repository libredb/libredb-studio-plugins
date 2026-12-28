/** That a read goes on behind the last record it read, whatever others delete and add before that place. */
import { describe, expect, test } from "bun:test";
import { firstPoint, type Part, type Point, readPart } from "../../src/follow";
import { idAt, numbered, type PagedCollection, pagedCollection, type StoredRecord } from "../helpers/paged-collection";

const LOST = "Records were deleted or moved faster than this read can follow. Run it again, or read by ids or a where.";
const place = { database: "d", id: "i" };
const ids = ({ rows }: Part) => rows.map((row) => row.get("id") as string);
const upTo = (from: number, to: number) => Array.from({ length: to - from }, (_, at) => idAt(from + at));
const without = (records: readonly StoredRecord[], from: number, to: number) =>
  records.filter((_, at) => at < from || at >= to);

function reading(collection: PagedCollection, first = 0) {
  const input = { send: collection.send, place, filter: { where: { k: 1 } }, include: new Set(["metadatas"]), first };
  return (point: Point = firstPoint(first), count = 250) => readPart(input, point, count);
}

/** Every id read to the end, with `change` made after the first `parts` parts. */
async function readAll(collection: PagedCollection, parts: number, change: () => void, first = 0): Promise<string[]> {
  const read = reading(collection, first);
  const found: string[] = [];
  let next: Point | undefined = firstPoint(first);
  for (let part = 0; next !== undefined; part += 1) {
    if (part === parts) change();
    // oxlint-disable-next-line no-await-in-loop -- each part starts where the one before it ended.
    const answer: Part = await read(next);
    found.push(...ids(answer));
    next = answer.next;
  }
  return found;
}

test("the first part asks for its records alone, each later one for the record before it too", async () => {
  const collection = pagedCollection(numbered(600));
  expect(await readAll(collection, 9, () => undefined)).toEqual(upTo(0, 600));
  const sent = { where: { k: 1 }, include: ["metadatas"] };
  expect(collection.bodies()).toEqual([
    { ...sent, limit: 250, offset: 0 },
    { ...sent, limit: 251, offset: 249 },
    { ...sent, limit: 251, offset: 499 },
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

describe("while others delete and add", () => {
  const all = numbered(1_000);

  test.each<[string, (records: readonly StoredRecord[]) => readonly StoredRecord[], string[]]>([
    ["three records before the place", (records) => without(records, 0, 3), upTo(0, 1_000)],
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
    ["everything", () => [], upTo(0, 500)],
    ["everything read, with others after it", (records) => records.slice(500), upTo(0, 1_000)],
    ["nothing, and new ones come at the end", (records) => [...records, { id: "new" }], [...upTo(0, 1_000), "new"]],
  ])("%s: none is passed over and none comes twice", async (_what, change, expected) => {
    const collection = pagedCollection(all);
    const read = await readAll(collection, 2, () => {
      collection.records = change(collection.records);
    });
    expect(read).toEqual(expected);
  });

  test.each([
    [100, [[1_700, 300]]],
    [
      700,
      [
        [1_700, 300],
        [1_400, 300],
        [1_100, 300],
      ],
    ],
  ])("the ids before the place are asked for alone, the nearest 300 first: %d deleted", async (deleted, expected) => {
    const collection = pagedCollection(numbered(4_000));
    const read = await readAll(collection, 8, () => {
      collection.records = without(collection.records, 0, deleted);
    });
    expect(read).toEqual(upTo(0, 4_000));
    const looks = collection.bodies().filter(({ include }) => (include as string[]).length === 0);
    expect(looks.map(({ offset, limit }) => [offset, limit])).toEqual(expected);
    expect(looks[0]?.where).toEqual({ k: 1 });
    expect(Math.max(...collection.bodies().map(({ limit }) => limit as number))).toBeLessThanOrEqual(300);
  });

  test("the records the text leaves out are not taken for read ones", async () => {
    const collection = pagedCollection(all);
    const read = await readAll(
      collection,
      1,
      () => {
        collection.records = without(collection.records, 0, 10);
      },
      100,
    );
    expect(read).toEqual(upTo(100, 1_000));
  });

  test("where no record that was read is left to tell the place, the read ends with an error", async () => {
    const far = pagedCollection(numbered(6_000));
    await expect(readAll(far, 12, () => (far.records = without(far.records, 0, 3_000)))).rejects.toMatchObject({
      kind: "query",
      message: LOST,
    });
    // What the text left out before its first record cannot be told from what is new.
    const skipped = pagedCollection(all);
    const change = () => {
      skipped.records = without(skipped.records, 100, 350);
    };
    await expect(readAll(skipped, 1, change, 100)).rejects.toThrow(LOST);
  });

  test("a place that moves each time it is found is given up after the fifth try", async () => {
    const collection = pagedCollection(numbered(3_000));
    let moves = 0;
    const read = readAll(collection, 4, () => {
      collection.before = () => {
        const { include } = collection.bodies().at(-1) ?? {};
        // Behind each look, so that the place it found is another one by the next part.
        if (moves === 0 || (include as string[]).length === 0) {
          moves += 1;
          collection.records = without(collection.records, 0, 1);
        }
      };
    });
    await expect(read).rejects.toThrow(LOST);
    const parts = collection.bodies().filter(({ include }) => (include as string[]).length > 0);
    expect(parts).toHaveLength(4 + 6);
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
