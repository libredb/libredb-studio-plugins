/** What reads the hits of one search: from window to window, or with one request where a second would not go on. */
import { describe, expect, test } from "bun:test";
import { hitsReader, type PageSize, usualPageSize } from "../../src/reader";
import { readRequest, type SearchRequest } from "../../src/request";
import { Model, seeded } from "../helpers/model";
import { refused } from "../helpers/scripted";
import { searched, type SearchedOptions } from "../helpers/searched";

interface Reading {
  readonly members?: object;
  readonly options?: SearchedOptions;
  readonly size?: PageSize;
}

function reading(count: number, { members = {}, options, size = usualPageSize() }: Reading = {}) {
  const model = new Model("oldest");
  for (let at = 0; at < count; at += 1) model.add(String(at), at, "t");
  const server = searched(model, options);
  const text = JSON.stringify({ search: { collection: "b", q: "*", ...members } });
  const reader = hitsReader(server.send, readRequest(text) as SearchRequest, size);
  return { model, server, reader, size };
}
const upTo = (from: number, to: number) => Array.from({ length: to - from }, (_, at) => String(from + at));

describe("a search whose order is its own", () => {
  test("is read to its end, and says nothing of it", async () => {
    const { reader } = reading(600);
    expect((await reader.next(300)).rows.map(({ id }) => id)).toEqual(upTo(0, 300));
    expect(reader).toMatchObject({ ended: false, whole: false, found: 600, inParts: true });
    expect(reader.atEnd()).toEqual([]);
    await reader.next(1_000);
    expect(reader).toMatchObject({ ended: true, whole: true });
    expect(reader.atEnd()).toEqual([]);
  });

  test("keeps what it has to know its rows by, which grows", async () => {
    const { reader } = reading(600);
    expect(reader.weight).toBe(0);
    await reader.next(300);
    expect(reader.weight).toBeGreaterThan(300 * 100);
  });

  test("goes on for another call from where this one is", async () => {
    const { reader, server } = reading(600);
    await reader.next(300);
    const other = reader.onward(server.send);
    await reader.next(10);
    expect((await other.next(1)).rows).toEqual([{ id: "300", text: "t" }]);
  });

  test("that gives fewer hits than match says so once, whoever goes on", async () => {
    const { model, reader, server } = reading(600);
    model.most = 400;
    // The last of them only ask whether there is really no more.
    // oxlint-disable-next-line no-await-in-loop -- each part goes on from the one before it.
    while (!reader.ended) await reader.next(1_000);
    expect(server.requests.length).toBeLessThanOrEqual(4);
    expect(reader.whole).toBe(false);
    const said = [
      "600 documents match, and the server gives none behind the first 400: the key or a setting of the server bounds the hits of a search.",
    ];
    expect(reader.onward(server.send).atEnd()).toEqual(said);
    expect(reader.atEnd()).toEqual(said);
    expect(reader.atEnd()).toEqual([]);
    expect(reader.onward(server.send).atEnd()).toEqual([]);
  });

  test("that was stopped says so, and not that hits are missing", async () => {
    const { model, reader } = reading(600);
    model.cut = (offset) => offset === 249;
    expect((await reader.next(1_000)).rows).toHaveLength(499);
    expect(reader.atEnd()).toEqual([
      "The server stopped this search after its time, so rows may be missing. Narrow it, or raise search_cutoff_ms.",
    ]);
    expect(reader.whole).toBe(false);
  });
});

describe("a search whose order changes with each request though its text does not say so", () => {
  /** As under a curation or a scoped key that sorts by chance: every request finds the rows in another order. */
  async function shuffled(seed: number) {
    const { model, reader } = reading(300);
    const random = seeded(seed);
    model.between = () => {
      for (const entry of model.entries.values()) entry.age = random(1_000_000);
    };
    const ids: unknown[] = [];
    while (!reader.ended) {
      // oxlint-disable-next-line no-await-in-loop -- each part goes on from the one before it.
      ids.push(...(await reader.next(1_000)).rows.map(({ id }) => id));
    }
    return { ids, reader };
  }

  test("is never told as whole where its rows are not all there", async () => {
    let short = 0;
    for (let seed = 1; seed <= 200; seed += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one read at a time.
      const read = await shuffled(seed).catch((error: Error) => error.message);
      if (typeof read === "string") {
        expect(read).toContain("Too much of this collection changed");
        continue;
      }
      if (read.ids.length === 300) continue;
      short += 1;
      expect(read.reader.whole).toBe(false);
      expect(read.reader.atEnd()).toEqual([
        `${read.ids.length} rows were read where 300 are now, so some may be missing or come twice: the collection changed meanwhile, or a curation or the key gives each request another order.`,
      ]);
    }
    expect(short).toBeGreaterThan(0);
  });
});

describe("a search each request orders anew", () => {
  const random = { sort_by: "_rand():asc" };

  test("is one request for the most of one, and says what it left", async () => {
    const { reader, server } = reading(600, { members: random });
    expect((await reader.next(3)).rows).toHaveLength(250);
    expect(server.windows()).toEqual([[[0, 250]]]);
    expect(reader).toMatchObject({ ended: true, whole: false, found: 600, inParts: false });
    expect(reader.atEnd()).toEqual([
      "The first 250 hits of this search are all that is read, because each request would sort them by chance anew.",
    ]);
  });

  test.each([
    ["every hit is there", 20, {}, [[0, 250]], 20, true],
    ["as many as one search gives are all there are", 250, {}, [[0, 250]], 250, true],
    ["the text asks for no more", 600, { limit: 5 }, [[0, 5]], 5, false],
  ] as const)("says nothing where %s", async (_what, count, more, window, given, whole) => {
    const { reader, server } = reading(count, { members: { ...random, ...more } });
    expect((await reader.next(3)).rows).toHaveLength(given);
    expect(server.windows()).toEqual([window] as never);
    expect(reader.atEnd()).toEqual([]);
    expect(reader.whole).toBe(whole);
  });

  test("says what it left of neighbours without a k, whose number is the one that was asked for", async () => {
    const neighbours = { vector_query: "v:([0.1])" };
    const { reader } = reading(250, { members: neighbours });
    await reader.next(3);
    expect(reader.whole).toBe(false);
    expect(reader.atEnd()[0]).toContain("vector_query has no k.");
    const few = reading(20, { members: neighbours });
    await few.reader.next(3);
    expect([few.reader.whole, few.reader.atEnd()]).toEqual([true, []]);
  });

  test("starts at the offset of the text", async () => {
    const { reader, server } = reading(600, { members: { ...random, offset: 590 } });
    expect((await reader.next(3)).rows).toHaveLength(10);
    expect(server.windows()).toEqual([[[590, 250]]]);
    expect(reader.atEnd()).toEqual([]);
  });

  test("is found by what the server says of its hits, where the text did not tell", async () => {
    const { reader, server } = reading(600, { options: { says: () => ({ hybrid_search_info: { rank: 1 } }) } });
    expect((await reader.next(3)).rows).toHaveLength(250);
    expect(server.windows()).toEqual([[[0, 3]], [[0, 250]]]);
    expect(reader.ended).toBe(true);
    expect(reader.onward(server.send).ended).toBe(true);
    expect(reader.atEnd()[0]).toContain("a rank of text and vector together");
  });
});

describe("a server that gives fewer hits to one search", () => {
  test("is asked again with its number, and never above it after that", async () => {
    const { reader, server, size } = reading(260, { options: { pageOf: 100 } });
    expect((await reader.next(1_000)).rows.map(({ id }) => id)).toEqual(upTo(0, 260));
    expect(size.most).toBe(100);
    expect(server.windows()).toHaveLength(2);
    expect(server.windows()[1]).toEqual([
      [0, 100],
      [99, 100],
      [198, 100],
      [297, 100],
    ]);
    const next = reading(5, { options: { pageOf: 100 }, size });
    await next.reader.next(1_000);
    expect(next.server.windows()).toHaveLength(1);
  });

  test("holds for a search that is read at once", async () => {
    const { reader } = reading(600, { members: { sort_by: "_rand():asc" }, options: { pageOf: 100 } });
    expect((await reader.next(1)).rows).toHaveLength(100);
    expect(reader.atEnd()[0]).toStartWith("The first 100 hits");
  });

  test.each([0, 250, 9_999])("is not asked for ever where it says %d", async (most) => {
    let asked = 0;
    const send = () => {
      asked += 1;
      return Promise.reject(refused(422, `Only upto ${most} hits can be fetched per page.`));
    };
    const request = readRequest('{"search": {"collection": "b", "q": "*"}}') as SearchRequest;
    await expect(hitsReader(send, request, usualPageSize()).next(5)).rejects.toThrow("Only upto");
    expect(asked).toBe(1);
  });
});

test("one document alone may have a whole answer, and several share less", async () => {
  const { reader, server } = reading(20);
  await reader.next(5);
  await reader.next(1);
  expect(server.requests.map(({ maxMib }) => maxMib)).toEqual([4, undefined]);
});
