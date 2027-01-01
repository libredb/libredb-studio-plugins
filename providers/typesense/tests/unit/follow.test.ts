/**
 * The reading on from window to window, over a collection that others write to between any two searches. Each run is
 * one of a seed, so a run that fails is named and fails again.
 *
 * What has to hold of a document nobody wrote to: it is given once. Where too much changed to tell, the read says so,
 * and then no row was given twice either.
 */
import { describe, expect, test } from "bun:test";
import { type Answered, type Ask, createFollower, type Follower, MOST, WINDOW } from "../../src/follow";
import { type Entry, Model, type Order, seeded } from "../helpers/model";

const ORDERS: readonly Order[] = ["newest", "oldest", "up", "down"];

function modelOf(count: number, order: Order = "newest"): Model {
  const model = new Model(order);
  for (let at = 0; at < count; at += 1) model.add(String(at), at, "t");
  return model;
}

const idsOf = (hits: readonly { readonly document: { readonly id?: unknown } }[]) =>
  hits.map(({ document }) => document.id as string);

async function drained(follower: Follower, model: Model, count = 1_000): Promise<string[]> {
  const given: string[] = [];
  while (!follower.ended) {
    // oxlint-disable-next-line no-await-in-loop -- each part goes on from the one before it.
    for (const id of idsOf((await follower.next(model.ask, count)).hits)) given.push(id);
  }
  return given;
}
const inOrder = (model: Model) => model.hits().map(({ entry }) => entry.id);
const follow = (windowOf = WINDOW, start = 0) => createFollower(start, () => windowOf);

describe("where nobody writes", () => {
  test.each([0, 1, 249, 250, 251, 996, 997, 998, 1_994, 2_600])(
    "%d hits are given once, in their order",
    async (count) => {
      for (const windowOf of [WINDOW, 100, 7, 2, 1]) {
        const size = windowOf < 7 ? Math.min(count, 60) : count;
        const model = modelOf(size);
        const follower = follow(windowOf);
        // oxlint-disable-next-line no-await-in-loop -- one read at a time.
        expect(await drained(follower, model)).toEqual(inOrder(model));
        expect(follower).toMatchObject({ at: size, found: size, cut: false, ended: true });
      }
    },
  );

  test("a part is one request of four windows, each from the last row of the one before it", async () => {
    const model = modelOf(2_600);
    const follower = follow();
    expect((await follower.next(model.ask, MOST)).hits).toHaveLength(MOST);
    await follower.next(model.ask, 3);
    expect(model.asked).toEqual([
      [
        [0, 250],
        [249, 250],
        [498, 250],
        [747, 250],
      ],
      [[996, 4]],
    ]);
    expect(MOST).toBe(997);
  });

  test("the offset of the text is where it starts", async () => {
    const model = modelOf(600);
    expect(await drained(follow(WINDOW, 590), model)).toEqual(inOrder(model).slice(590));
    expect(await drained(follow(WINDOW, 600), model)).toEqual([]);
    expect(await drained(follow(WINDOW, 9_999), model)).toEqual([]);
  });
});

/** Writes of one kind between two searches. */
type Writer = (model: Model, random: (below: number) => number, touch: (id: string) => void, last?: string) => void;
let added = 0;
const some = (model: Model, random: (below: number) => number, last?: string): Entry | undefined => {
  if (last !== undefined && random(3) === 0 && model.entries.has(last)) return model.entries.get(last);
  return [...model.entries.values()][random(model.entries.size)];
};
const WRITERS: Readonly<Record<string, Writer>> = {
  add(model, random, touch) {
    added += 1;
    model.add(`new ${added}`, random(100), "t");
    touch(`new ${added}`);
  },
  delete(model, random, touch, last) {
    const entry = some(model, random, last);
    if (entry === undefined) return;
    touch(entry.id);
    model.entries.delete(entry.id);
  },
  change(model, random, touch, last) {
    const entry = some(model, random, last);
    if (entry === undefined) return;
    touch(entry.id);
    entry.key = random(100);
    entry.text = `changed ${random(1_000_000)}`;
  },
  "delete many"(model, random, touch) {
    for (let left = random(model.entries.size / 2); left > 0; left -= 1) WRITERS.delete?.(model, random, touch);
  },
};

interface Told {
  readonly outcome: "right" | "said" | "wrong";
  readonly requests: number;
}

/** One read of a seed with its writers, held against what nobody wrote to. */
async function readBeside(seed: number, order: Order, kinds: readonly string[], pins: boolean): Promise<Told> {
  const random = seeded(seed);
  const count = [8, 40, 130, 300][random(4)] as number;
  const size = [5, 20, 50, WINDOW][random(4)] as number;
  const model = new Model(order);
  for (let at = 0; at < count; at += 1) model.add(String(at), random(40), "t");
  for (let left = pins ? 1 + random(4) : 0; left > 0; left -= 1) model.pinned.set(random(count), String(random(count)));
  const touched = new Set(model.pinned.values());
  const given: string[] = [];
  const rate = random(4);
  model.between = () => {
    for (let left = random(rate + 1); left > 0; left -= 1) {
      WRITERS[kinds[random(kinds.length)] as string]?.(model, random, (id) => touched.add(id), given.at(-1));
    }
  };
  let follower = follow(size);
  let paged = 0;
  let said = false;
  try {
    while (!follower.ended) {
      // oxlint-disable-next-line no-await-in-loop -- each part goes on from the one before it.
      for (const id of idsOf((await follower.next(model.ask, 1 + random(size * 4))).hits)) given.push(id);
      if (given.length - paged > 60) {
        paged = given.length;
        follower = follower.copy();
      }
    }
  } catch (error) {
    if (!(error as Error).message.startsWith("Too much of this collection changed")) throw error;
    said = true;
  }
  const times = new Map<string, number>();
  for (const id of given) times.set(id, (times.get(id) ?? 0) + 1);
  const wrong = [...model.entries.keys()].some((id) => {
    const count = times.get(id) ?? 0;
    return !touched.has(id) && (said ? count > 1 : count !== 1);
  });
  return { outcome: wrong ? "wrong" : said ? "said" : "right", requests: model.requests };
}

describe("where others write between any two searches", () => {
  test.each<[string, readonly string[], boolean]>([
    ["add", ["add"], false],
    ["delete", ["delete"], false],
    ["change", ["change"], false],
    ["do all of it", ["add", "delete", "change"], false],
    ["do all of it beside curated rows", ["add", "delete", "change"], true],
    ["delete half of it", ["add", "delete", "delete many"], false],
    ["delete half of it beside curated rows", ["add", "delete", "delete many"], true],
  ])("and %s", async (_what, kinds, pins) => {
    const wrong: string[] = [];
    let right = 0;
    for (let seed = 0; seed < 60; seed += 1) {
      for (const order of ORDERS) {
        // oxlint-disable-next-line no-await-in-loop -- one read at a time, so a failure names its seed.
        const { outcome, requests } = await readBeside(seed, order, kinds, pins);
        if (outcome === "wrong") wrong.push(`seed ${seed}, ${order}`);
        if (outcome === "right") right += 1;
        expect(requests).toBeLessThan(2_000);
      }
    }
    expect(wrong).toEqual([]);
    // A read that always gave up would be right of nothing.
    expect(right).toBeGreaterThan(150);
  });

  test("the numbers alone would be wrong, which the same check finds", async () => {
    // A follower that asks for the next number, as the server's own paging does.
    const model = modelOf(300);
    const given: string[] = [];
    model.between = () => void model.entries.delete(inOrder(model)[0] as string);
    for (let offset = 0; offset < 300; offset += 50) {
      // oxlint-disable-next-line no-await-in-loop -- each page is the next number.
      given.push(...idsOf((await model.ask([{ offset, limit: 50 }], true)).found[0]?.hits ?? []));
    }
    expect([...model.entries.keys()].every((id) => given.includes(id))).toBe(false);
  });
});

describe("one change between two parts", () => {
  /** What is read behind the first 20 rows of 200 once `change` was made. */
  async function after(change: (model: Model) => void) {
    const model = modelOf(200);
    const follower = follow();
    const first = idsOf((await follower.next(model.ask, 20)).hits);
    change(model);
    const before = model.requests;
    const rest = await drained(follower, model);
    return { first, rest, model, requests: model.requests - before };
  }

  test("none is one request", async () => {
    const { first, rest, model, requests } = await after(() => undefined);
    expect([...first, ...rest]).toEqual(inOrder(model));
    expect(requests).toBe(1);
  });

  test("the last row read is gone, changed or moved to the front", async () => {
    for (const change of [
      (model: Model) => void model.entries.delete("180"),
      (model: Model) => void ((model.entries.get("180") as Entry).text = "other"),
      (model: Model) => model.add("180", 0, "t"),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one change at a time.
      const { rest, requests } = await after(change);
      // The changed one is another row by its content.
      expect(rest.filter((id) => id !== "180")).toEqual(Array.from({ length: 180 }, (_, at) => String(179 - at)));
      expect(requests).toBeLessThanOrEqual(3);
    }
  });

  test("a row that was read and changed since is given again as it is now", async () => {
    const { rest } = await after((model) => {
      model.entries.delete("185");
      model.add("185", 0, "new content");
      model.entries.delete("180");
    });
    expect(rest).toContain("185");
  });

  test("every row that was read is gone", async () => {
    const { rest } = await after((model) => {
      for (let id = 180; id < 200; id += 1) model.entries.delete(String(id));
    });
    expect(rest).toEqual(Array.from({ length: 180 }, (_, at) => String(179 - at)));
  });

  test("one row moved unseen among many that were deleted does not stand for those before it", async () => {
    const model = modelOf(3_000, "down");
    const follower = follow();
    const given: string[] = [];
    while (follower.at < 1_500) {
      // oxlint-disable-next-line no-await-in-loop -- each part goes on from the one before it.
      given.push(...idsOf((await follower.next(model.ask, 250)).hits));
    }
    const untouched = new Set(inOrder(model));
    for (const id of given.slice(-600, -200)) {
      model.entries.delete(id);
      untouched.delete(id);
    }
    // It was read, and stands now behind rows that were not. Nothing the result shows of it changed.
    const moved = given.at(-700) as string;
    untouched.delete(moved);
    (model.entries.get(moved) as Entry).key = Number(given.at(-1)) - 300.5;
    const rest = await drained(follower, model).catch((error: Error) => error.message);
    if (typeof rest === "string") expect(rest).toContain("Too much of this collection changed");
    else expect([...untouched].filter((id) => !given.includes(id) && !rest.includes(id))).toEqual([]);
  });

  test("the rows before an offset are not known, and one of them that is deleted ends no read", async () => {
    const model = modelOf(2_000);
    const follower = follow(WINDOW, 1_000);
    const given = idsOf((await follower.next(model.ask, 20)).hits);
    model.entries.delete("1500");
    given.push(...(await drained(follower, model)));
    expect(given).toEqual(Array.from({ length: 1_000 }, (_, at) => String(999 - at)));
  });

  test("the whole collection is gone", async () => {
    const { rest, requests } = await after((model) => model.entries.clear());
    expect(rest).toEqual([]);
    expect(requests).toBeLessThanOrEqual(3);
  });
});

describe("what ends a read", () => {
  test("a search that was stopped, in each of the windows, with the rows it has", async () => {
    for (const nth of [0, 1, 2, 3]) {
      const model = modelOf(2_000);
      model.cut = (offset) => offset === nth * (WINDOW - 1);
      const follower = follow();
      // oxlint-disable-next-line no-await-in-loop -- one read at a time.
      expect(await drained(follower, model)).toEqual(inOrder(model).slice(0, nth * (WINDOW - 1) + WINDOW));
      expect(follower).toMatchObject({ cut: true, ended: true });
      expect(model.requests).toBe(1);
    }
  });

  test("a search that was stopped while the place was looked for", async () => {
    const model = modelOf(2_000);
    const follower = follow();
    await follower.next(model.ask, 1_500);
    model.cut = () => true;
    model.entries.delete(String(2_000 - MOST));
    expect((await follower.next(model.ask, 10)).hits).toEqual([]);
    expect(follower).toMatchObject({ cut: true, ended: true });
  });

  test("a place that moves with every look says so, after a number of requests", async () => {
    const model = modelOf(4_000);
    const follower = follow();
    for (let part = 0; part < 2; part += 1) {
      // oxlint-disable-next-line no-await-in-loop -- each part goes on from the one before it.
      await follower.next(model.ask, MOST);
    }
    let next = 4_000;
    model.between = () => {
      for (let left = 0; left < 2_000; left += 1) model.add(String((next += 1)), 0, "t");
    };
    model.between();
    const before = model.requests;
    await expect(follower.next(model.ask, 100)).rejects.toMatchObject({
      kind: "query",
      message:
        "Too much of this collection changed while it was read, so the rows behind these cannot be told from those shown. Run it again, with a limit or a filter.",
    });
    expect(model.requests - before).toBeLessThanOrEqual(6);
  });

  test("no window with fewer hits than it was asked for while more match, as where some were deleted meanwhile", async () => {
    for (const missing of [1, 6, 249]) {
      const model = modelOf(2_000);
      const deleted = new Set<string>();
      let asked = 0;
      // The server counted them and found their places, and they are gone as it reads the documents.
      const ask: Ask = async (windows, alone) => {
        const { found, weight } = await model.ask(windows, alone);
        asked += 1;
        const [first, ...others] = found as [Answered, ...Answered[]];
        if (asked % 2 === 0) return { found, weight };
        const gone = new Set(idsOf(first.hits.slice(-missing)));
        for (const id of gone) {
          deleted.add(id);
          model.entries.delete(id);
        }
        const left = first.hits.filter(({ document }) => !gone.has(document.id as string));
        return { found: [{ ...first, hits: left }, ...others], weight };
      };
      const follower = follow();
      const given: string[] = [];
      while (!follower.ended) {
        // oxlint-disable-next-line no-await-in-loop -- each part goes on from the one before it.
        given.push(...idsOf((await follower.next(ask, 250)).hits));
      }
      expect(given).toEqual([...new Set(given)]);
      expect(inOrder(model).filter((id) => !given.includes(id))).toEqual([]);
      expect(deleted.size).toBeGreaterThan(0);
    }
  });

  test("a document without its id, which the text took out", async () => {
    const follower = follow();
    const document = { title: "x" };
    const ask = async () => ({
      found: [{ hits: [{ document, curated: false, said: {} }], found: 1, cut: false }],
      weight: 1,
    });
    await expect(follower.next(ask, 1)).rejects.toMatchObject({
      kind: "query",
      message:
        "Each row needs its id here. Take id, and a name with a star that covers it, out of exclude_fields, or use an API key that does not leave it out.",
    });
  });

  test("a failure, which leaves the read where it was", async () => {
    const model = modelOf(600);
    const follower = follow();
    const first = idsOf((await follower.next(model.ask, 300)).hits);
    await expect(follower.next(() => Promise.reject(new Error("broken")), 5)).rejects.toThrow("broken");
    expect([...first, ...(await drained(follower, model))]).toEqual(inOrder(model));
  });
});

describe("a place that is looked for", () => {
  const hit = (id: string) => ({ document: { id }, curated: false, said: {} });
  const known = Array.from({ length: 30 }, (_, at) => hit(String(at)));
  /** A read of 30 rows, whose place shows another row from then on. `look` is what a window to look in answers. */
  async function moved(look: (limit: number) => object) {
    let asked = 0;
    const follower = follow(WINDOW, 100);
    await follower.next(async () => ({ found: [{ hits: known, found: 1_000, cut: false }], weight: 1 }), 30);
    const next = follower.next(async ([window], alone) => {
      asked += 1;
      // No read needs as many, and one without an end would hold the tests.
      if (asked > 40) throw new Error("asked for ever");
      const answered = alone ? look(window!.limit) : { hits: [hit("another")] };
      return { found: [{ hits: [], found: 1_000, cut: false, ...answered }], weight: 1 };
    }, 2);
    return { follower, next };
  }

  test("is given up where it is found and lost again each time", async () => {
    const { next } = await moved((limit) => ({ hits: known.slice(-limit) }));
    await expect(next).rejects.toMatchObject({
      kind: "query",
      message: expect.stringContaining("Too much of this collection changed"),
    });
  });

  test("is not taken from a search that the server stopped", async () => {
    const { follower, next } = await moved(() => ({ hits: [known[29], hit("new")], cut: true }));
    expect((await next).hits).toEqual([]);
    expect(follower).toMatchObject({ cut: true, ended: true, at: 130 });
  });
});

test("curated rows keep their places, and a window full of them is passed", async () => {
  const model = modelOf(60);
  for (let place = 5; place < 30; place += 1) model.pinned.set(place, String(place));
  const given = await drained(follow(10), model, 3);
  expect(given).toEqual(inOrder(model));
  expect(new Set(given).size).toBe(60);
});

test("a copy goes on by itself, and what is kept is bounded", async () => {
  const model = modelOf(5_000);
  const follower = follow();
  const first = idsOf((await follower.next(model.ask, 300)).hits);
  const copy = follower.copy();
  const rest = await drained(copy, model);
  expect([...first, ...rest]).toEqual(inOrder(model));
  expect(follower.at).toBe(300);
  expect(copy.weight).toBeWithin(1_000 * 150, 1_000 * 160);
  expect(follower.weight).toBeLessThan(copy.weight);
});
