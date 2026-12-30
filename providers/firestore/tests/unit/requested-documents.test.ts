/** The documents a `getAll` names, put in its order: what waits, what is asked again, and that it always ends. */
import { describe, expect, test } from "bun:test";
import { REQUESTED_SENTENCES, RequestedDocuments } from "../../src/console/requested";
import { LIMITS } from "../../src/constants";
import { RESULT_SENTENCES } from "../../src/results";
import { full, TARGET } from "../helpers/firestore-console";
import { openedAnswer } from "../helpers/firestore-fake-client";

const ROOT = full("");

/** The paths `order` names, read to their end from a Firestore that answers each request with `answer`. */
async function readAll(order: readonly string[], answer: (paths: readonly string[]) => unknown) {
  const requests: string[][] = [];
  const times: (string | undefined)[] = [];
  /** The answers that were neither closed nor read to their end. */
  let open = 0;
  let largest = 0;
  const ask = async (names: readonly string[], readTime?: string) => {
    times.push(readTime);
    const paths = names.map((name) => name.slice(ROOT.length));
    requests.push(paths);
    if (requests.length > 500) throw new Error("the documents are asked for without an end");
    const answered = answer(paths);
    const value = Array.isArray(answered)
      ? answered.map((element: object) => ({ readTime: "2026-12-30T10:00:00.000001Z", ...element }))
      : answered;
    // Firestore writes a large number as 1e20, where JSON.stringify writes its 21 digits.
    const opened = openedAnswer(
      value,
      { kind: "batchGet" },
      JSON.stringify(value).replaceAll(`1${"0".repeat(20)}`, "1e20"),
    );
    open += 1;
    const close = opened.close.bind(opened);
    let isOpen = true;
    opened.close = () => {
      if (isOpen) open -= 1;
      isOpen = false;
      close();
    };
    return opened;
  };
  const documents = new RequestedDocuments(ask, order, TARGET, () => {});
  const seen: string[] = [];
  const missing: string[] = [];
  let announced = 0;
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- one read after the other.
    const read = await documents.read();
    if (read.nextRowBytes !== undefined) announced += 1;
    for (const element of read.elements as { found?: { name: string }; missing?: string }[]) {
      if (element.found === undefined) missing.push(element.missing!.slice(ROOT.length));
      else seen.push(element.found.name.slice(ROOT.length));
    }
    if (read.elements.length > 1) largest = Math.max(largest, JSON.stringify(read.elements).length);
    done = read.done;
  }
  return {
    open,
    largest,
    times,
    seen,
    missing,
    announced,
    sizes: requests.map(({ length }) => length),
    bytes: documents.bytes,
  };
}

const found = (path: string, chars = 0, extra: object = {}) => ({
  found: { name: full(path), fields: { t: { stringValue: "x".repeat(chars) }, ...extra } },
});
const paths = (count: number) => Array.from({ length: count }, (_, at) => `c/${at}`);

describe("documents in the order they were named", () => {
  test("whatever order they come in, repeats and missing ones among them", async () => {
    let seed = 11;
    const random = (most: number) => (seed = (seed * 48_271) % 2_147_483_647) % most;
    for (let round = 0; round < 60; round += 1) {
      const order = Array.from({ length: 1 + random(400) }, () => `c/${random(300)}`);
      const isMissing = (path: string) => path.endsWith("7");
      const chars = [0, 500, 90_000][random(3)]!;
      // oxlint-disable-next-line no-await-in-loop -- one round after the other.
      const read = await readAll(order, (asked) => {
        expect(new Set(asked).size).toBe(asked.length);
        const answers = asked.map((path) => (isMissing(path) ? { missing: full(path) } : found(path, chars)));
        return answers
          .map((answer) => ({ answer, at: random(1_000) }))
          .toSorted((a, b) => a.at - b.at)
          .map(({ answer }) => answer);
      });
      expect(read.seen).toEqual(order.filter((path) => !isMissing(path)));
      expect(read.missing).toEqual(order.filter(isMissing));
      // What waited is answered 256 KiB at a time, and one more document.
      expect(read.largest).toBeLessThan(256 * 1024 + 100_000);
    }
    // The rounds read some hundred megabytes, which takes a slow machine more than the 5 s a test has by itself.
  }, 60_000);

  test("one that Firestore did not name is missing, and one that nobody asked for is no row", async () => {
    const read = await readAll(["c/a", "c/b", "c/d"], () => [found("c/other"), found("c/b"), found("c/a")]);
    expect(read).toMatchObject({ seen: ["c/a", "c/b"], missing: ["c/d"], sizes: [3] });
    expect(await readAll(paths(100), () => [])).toMatchObject({ seen: [], missing: paths(100), sizes: [100] });
  });

  test("one named again is not asked for again where the request before it holds it", async () => {
    const { seen, sizes } = await readAll([...paths(100), "c/3", "c/7"], (asked) => asked.map((path) => found(path)));
    expect(seen).toEqual([...paths(100), "c/3", "c/7"]);
    expect(sizes).toEqual([100]);
  });

  test("a later answer that is no list fails, and is no end", async () => {
    for (const other of [{}, null, { error: { code: 500, message: "boom" } }]) {
      let requests = 0;
      const reading = readAll(paths(300), (asked) =>
        (requests += 1) === 1 ? asked.map((path) => found(path)) : other,
      );
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      await expect(reading).rejects.toThrow(RESULT_SENTENCES.malformed("a document read"));
    }
  });

  test("the requests grow with small documents, to 1,000 at the most", async () => {
    const { sizes } = await readAll(paths(3_000), (asked) => asked.map((path) => found(path)));
    expect(sizes).toEqual([100, 1_000, 1_000, 900]);
  });

  test("more than 4 MiB that would wait are asked for again, fewer at a time", async () => {
    const each = 200_000;
    const { seen, sizes, open } = await readAll(paths(120), (asked) =>
      asked.map((path) => found(path, each)).toReversed(),
    );
    expect(seen).toEqual(paths(120));
    expect(sizes[0]).toBe(100);
    // Every request but the first was read to its end, and the first was ended.
    expect(open).toBe(sizes.length - 1);
    for (const size of sizes.slice(1)) expect(size * each).toBeLessThanOrEqual(LIMITS.readAheadBytes);
    expect(sizes).toHaveLength(1 + Math.ceil(120 / Math.floor(LIMITS.readAheadBytes / (each + 115))));
  });

  test("it ends although what waits takes more than what came", async () => {
    // As JSON a number of 1e20 takes 21 digits, so the text that waits is five times the one that was sent.
    const numbers = JSON.parse(`[${Array(40_000).fill("1e20").join(",")}]`) as number[];
    const wide = { n: { arrayValue: { values: numbers.map((doubleValue) => ({ doubleValue })) } } };
    const { seen } = await readAll(paths(12), (asked) => asked.map((path) => found(path, 0, wide)).toReversed());
    expect(seen).toEqual(paths(12));
  });

  test("a close ends the request that was not answered yet", async () => {
    let ended = 0;
    const documents = new RequestedDocuments(
      () => new Promise(() => {}),
      ["c/a"],
      TARGET,
      () => (ended += 1),
    );
    void documents.read();
    documents.close();
    expect(ended).toBe(1);
  });

  test("later requests read as of the latest time the first one answered", async () => {
    const at = (readTime?: string) => ({ readTime });
    const timesOf = async (first: readonly object[]) => {
      let requests = 0;
      const { times } = await readAll(paths(1_200), (asked) => {
        requests += 1;
        if (requests === 1) return asked.map((path, index) => ({ ...found(path), ...first[index % first.length] }));
        // What a later one says of its own time changes nothing.
        return asked.map((path) => ({ ...found(path), ...at("2027-01-01T00:00:00Z") }));
      });
      return times;
    };
    for (const [first, latest] of [
      [[at("2026-12-30T10:00:00Z"), at("2026-12-30T10:00:00.5Z")], "2026-12-30T10:00:00.500000Z"],
      [[at("2026-12-30T10:00:01.123456000Z"), at("2026-12-30T10:00:00.999Z")], "2026-12-30T10:00:01.123456Z"],
      [[at("2026-12-30T10:00:01Z"), at()], "2026-12-30T10:00:01.000000Z"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect(await timesOf(first)).toEqual([undefined, latest, latest]);
    }
    for (const none of [undefined, "yesterday", "2026-12-30T10:00:00.123456789Z", 5]) {
      const first = { readTime: none as string };
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await expect(timesOf([first])).rejects.toThrow(REQUESTED_SENTENCES.noReadTime);
      // A single request needs no time.
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await readAll(["c/a"], () => [{ ...found("c/a"), ...first }])).seen).toEqual(["c/a"]);
    }
  });

  test("the bytes of every request are counted", async () => {
    const { bytes } = await readAll(paths(150), (asked) => asked.map((path) => found(path, 1_000)));
    expect(bytes).toBeGreaterThan(150_000);
  });
});
