/**
 * A target that answers past each bound. The client reads it in a Node.js child with 512 MB of heap and a time limit,
 * so an answer that is not stopped fails that child within seconds.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { elems, jsonIetf, type OnceMessage, startTarget, stopTargets, SYNC, type Update } from "../helpers/fake-target";
import { builtForNode, type NodeChild } from "../helpers/node-child";
import {
  held,
  rawJson,
  rawNotification,
  rawPath,
  rawPrefix,
  rawString,
  startRawTarget,
  varint,
} from "../helpers/raw-target";

const BOUND_MS = 120_000;
let child: NodeChild;
beforeAll(async () => {
  child = await builtForNode();
}, BOUND_MS);
afterAll(() => {
  child.remove();
  stopTargets();
});

/** Runs one request in the child and answers its rows' count, its warnings or the refusal, and the heap it ended on. */
const READ = (request: object, ms = 20_000) => `
  const { handle } = await open();
  const outcome = await run(handle, ${JSON.stringify(request)}, ${ms}).then(
    ({ rows, warnings }) => ({ rows: rows.length, columns: Object.keys(rows[0] ?? {}).length, warnings }),
    (error) => ({ refused: error.message }),
  );
  await record.impl.close(handle, context());
  print(outcome);`;

const leaf = (name: string): Update => ({ path: elems("a", name), val: { string_val: "" } });

/** Messages of `size` updates without an end, each distinct. */
function* endless(size: number, text = ""): Generator<OnceMessage> {
  for (let n = 0; ; n++) {
    yield {
      update: {
        update: Array.from({ length: size }, (_, i) => ({ ...leaf(`x${n}-${i}`), val: { string_val: text } })),
      },
    };
  }
}

function* first(count: number, messages: Iterable<OnceMessage>): Generator<OnceMessage> {
  let sent = 0;
  for (const message of messages) {
    if (sent++ === count) return;
    yield message;
  }
}

const once = (messages: () => Iterable<OnceMessage>) => ({
  once: ({ request }: { request: { subscribe: { updates_only: boolean } } }) =>
    request.subscribe.updates_only ? [SYNC] : messages(),
});

describe("a target that answers past a bound", () => {
  test(
    "with more updates than are kept is cut and says so",
    async () => {
      const { port } = await startTarget(once(() => first(70, endless(1_000))));
      const outcome = await child.run(READ({ once: "/a", limit: 5 }), port);
      expect(outcome["rows"]).toBe(5);
      expect(outcome["warnings"]).toContainEqual(expect.stringContaining("cut at 50,000 updates"));
    },
    BOUND_MS,
  );

  test(
    "with a stream of more than 16 MiB is cut and says so",
    async () => {
      const { port } = await startTarget(once(() => first(40, endless(1, "y".repeat(1024 * 1024)))));
      const outcome = await child.run(READ({ once: "/a" }), port);
      expect(outcome["rows"]).toBeLessThan(17);
      expect(outcome["warnings"]).toContainEqual(expect.stringContaining("cut at 16 MiB"));
    },
    BOUND_MS,
  );

  test(
    "with one message over 16 MiB is refused",
    async () => {
      const big: Update = { path: elems("a"), val: { string_val: "y".repeat(17 * 1024 * 1024) } };
      const { port } = await startTarget({ get: () => [{ update: [big] }] });
      expect((await child.run(READ({ get: "/a" }), port))["refused"]).toContain("larger than this provider reads");
    },
    BOUND_MS,
  );

  test(
    "with small bytes that decode to millions of objects is refused before they are decoded",
    async () => {
      const empties = Array.from({ length: 1_100_000 }, () => ({ path: null, val: null }));
      const { port } = await startTarget({ get: () => [{ update: empties }] });
      expect((await child.run(READ({ get: "/a" }), port))["refused"]).toContain("1,000,000 fields and values");
    },
    BOUND_MS,
  );

  test(
    "with JSON nested too deep is refused and not parsed",
    async () => {
      const nested = "[".repeat(5_000_000);
      const { port } = await startTarget({ get: () => [{ update: [{ path: elems("a"), val: jsonIetf(nested) }] }] });
      expect((await child.run(READ({ get: "/a" }), port))["refused"]).toContain("nested deeper than 64 levels");
    },
    BOUND_MS,
  );

  test(
    "that never says it is done meets the call's deadline",
    async () => {
      const { port } = await startTarget({
        once: ({ request }) =>
          request.subscribe.updates_only ? [SYNC] : [{ update: { update: [leaf("x")] } }, "hold"],
      });
      expect((await child.run(READ({ once: "/a" }, 1_000), port))["refused"]).toContain("did not finish its answer");
    },
    BOUND_MS,
  );
});

/**
 * Small answers whose cost is not in their bytes. Each took gigabytes or minutes of the process when it was built
 * first and bounded after, so without the bound the child runs out of its heap or its time.
 */
describe("a small answer that would cost much", () => {
  const REFUSED = "1,000,000 fields and values";
  const TOO_MANY = 8_000_000;
  const a = rawPath(["a"]);
  const json = (text: string) => rawNotification(rawJson(a, text));
  const list = (count: number, item: (index: number) => string) => Array.from({ length: count }, (_, i) => item(i));
  const empties = () => Buffer.alloc(TOO_MANY * 2 - 1_000_000, Buffer.from([0x22, 0]));
  const under = (prefix: Buffer) =>
    rawNotification(rawPrefix(prefix), ...list(49_000, String).map((name) => rawString(rawPath([name]), "x")));
  const get = async (bytes: Buffer, request: object = {}) =>
    child.run(READ({ get: "/a", limit: 5, ...request }), await startRawTarget({ get: bytes }));

  test.each<[string, () => Buffer]>([
    ["numbers in one JSON value", () => json(`[${"1,".repeat(TOO_MANY)}1]`)],
    ["objects in one JSON value", () => json(`[${"{},".repeat(TOO_MANY / 2)}{}]`)],
    ["numbers before JSON that does not parse", () => json(`[${"1,".repeat(TOO_MANY / 2)}${":".repeat(TOO_MANY)}`)],
    ["a prefix of 5,000 elements", () => under(rawPath(list(5_000, () => "p")))],
    ["a prefix of 1 MiB", () => under(rawPath(["p".repeat(1024 * 1024)]))],
  ])(
    "%s is refused",
    async (_name, bytes) => {
      expect((await get(bytes()))["refused"]).toContain(REFUSED);
    },
    BOUND_MS,
  );

  test(
    "a level under a prefix of 1 MiB is refused, by Get",
    async () => {
      const port = await startRawTarget({ get: under(rawPath(["p".repeat(1024 * 1024)])) });
      const outcome = await child.run(
        `const { handle } = await open();
       const level = { cursor: "0", count: 5, level: true, pattern: "" };
       print(await record.impl.objects.keyScan(handle, level, context()).then(() => ({}), (error) => ({ refused: error.message })));`,
        port,
      );
      expect(outcome["refused"]).toContain(REFUSED);
    },
    BOUND_MS,
  );

  // Where the count and the decoder read bytes differently, what the one passes over the other builds.
  test.each<[string, () => Buffer]>([
    ["behind a group", () => rawNotification(Buffer.from([0x5b, 0x5c]), empties())],
    [
      "behind a tag past 32 bits",
      () => {
        const updates = empties();
        return Buffer.concat([Buffer.from([0x8a, 0x80, 0x80, 0x80, 0x10]), varint(updates.length), updates]);
      },
    ],
    [
      "in a message sent as a number",
      () => {
        const lists = held(4, held(3, held(8, Buffer.alloc(15_000_000, Buffer.from([0x0a, 0])))));
        return Buffer.concat([Buffer.from([0x08]), varint(lists.length), lists]);
      },
    ],
    [
      "in an update that is longer than its notification",
      () => {
        // The notification ends after the update's length, so what follows it is also a field of the answer itself.
        const value = held(3, held(8, Buffer.alloc(15_000_000, Buffer.from([0x0a, 0]))));
        const update = Buffer.concat([Buffer.from([0x22]), varint(value.length)]);
        return Buffer.concat([held(1, update), value]);
      },
    ],
    [
      "behind a number sent as bytes",
      () => {
        const updates = empties();
        return rawNotification(Buffer.from([0x0a]), varint(updates.length), updates);
      },
    ],
  ])(
    "millions of parts %s are refused",
    async (_name, bytes) => {
      expect((await get(bytes()))["refused"]).toContain("could not be read");
    },
    BOUND_MS,
  );

  // A leaf-list of 150,000 numbers, two parts each.
  const numbers = held(3, held(8, Buffer.alloc(600_000, Buffer.from([0x0a, 2, 0x18, 1]))));
  const counted = (name: string) => rawNotification(held(4, Buffer.concat([held(1, rawPath(["a", name])), numbers])));

  test(
    "a stream over the bound is cut where it passed it, and keeps every message before",
    async () => {
      const port = await startRawTarget({ once: ["b", "c", "d", "e", "f"].map(counted) });
      const outcome = await child.run(READ({ once: "/a" }), port);
      const cut = expect.arrayContaining([expect.stringContaining(`The answer was cut at ${REFUSED}`)]);
      expect(outcome).toMatchObject({ rows: 3, warnings: cut });
      const small = await startRawTarget({ once: [json("[1,2]"), rawNotification(empties())] });
      expect(await child.run(READ({ once: "/a" }), small)).toMatchObject({ rows: 1, warnings: cut });
    },
    BOUND_MS,
  );

  test(
    "a stream is cut where its prefix or its JSON passes the bound after the fields were counted",
    async () => {
      const prefixed = under(rawPath(list(50, () => "p")));
      const byPrefix = await child.run(READ({ once: "/p", limit: 5 }), await startRawTarget({ once: [prefixed] }));
      expect(byPrefix).toMatchObject({
        rows: 5,
        warnings: expect.arrayContaining([expect.stringContaining("cut at")]),
      });
      const half = json(`[${"1,".repeat(600_000)}1]`);
      const byJson = await child.run(READ({ once: "/a" }), await startRawTarget({ once: [half, half] }));
      expect(byJson).toMatchObject({ rows: 1, warnings: expect.arrayContaining([expect.stringContaining("cut at")]) });
    },
    BOUND_MS,
  );

  test.each<[string, () => Buffer[]]>([
    ["its fields", () => [rawNotification(empties()), counted("b")]],
    ["its JSON", () => [json(`[${"1,".repeat(TOO_MANY)}1]`), counted("b")]],
  ])(
    "a stream whose first message alone passes the bound by %s is refused, since nothing of it is kept",
    async (_name, messages) => {
      const port = await startRawTarget({ once: messages() });
      expect((await child.run(READ({ once: "/a" }), port))["refused"]).toContain(REFUSED);
    },
    BOUND_MS,
  );

  test(
    "a device of 60,000 small leaves without Get shows what came before the cut, everywhere, and says so",
    async () => {
      // Twenty parts a leaf and one for each message of a hundred, so 499 messages fit.
      const above = ["interfaces", "interface", "subinterfaces", "subinterface", "state", "counters", "in"];
      const messages = Array.from({ length: 600 }, (_m, n) =>
        rawNotification(
          ...Array.from({ length: 100 }, (_l, i) => rawString(rawPath([...above, `leaf${n}-${i}`]), "1")),
        ),
      );
      const outcome = await child.run(
        `const { handle } = await open();
         const scan = (pattern) => record.impl.objects.keyScan(handle, { cursor: "0", count: 5, level: true, pattern }, context());
         const rows = await run(handle, { once: "/interfaces", limit: 5 });
         const tree = await record.impl.objects.tree(handle, { action: "count", container: [] }, context());
         const source = await record.impl.objects.source(handle, { path: ["interfaces"], kind: "node" }, context());
         const [{ text, ...part }] = source.parts;
         const levels = [await scan(""), await scan("${above.join("/")}/")];
         print({ warnings: rows.warnings, counts: tree.counts, part, leaves: JSON.parse(text).length, levels });`,
        await startRawTarget({ once: messages }),
      );
      const incomplete = { scope: "incomplete", endReason: expect.stringContaining(`more than ${REFUSED}`) };
      expect(outcome).toMatchObject({
        warnings: [
          expect.stringContaining("5 of 49900 rows are shown"),
          expect.stringContaining(`The answer was cut at ${REFUSED}`),
        ],
        counts: { node: { count: 1, sampledFrom: expect.stringContaining(REFUSED) } },
        leaves: 49_900,
        part: { truncated: { limit: 1_000_000, reason: `The answer was cut at ${REFUSED}.` } },
        levels: [
          { prefixes: ["interfaces/"], readOutcome: incomplete },
          { cursor: expect.stringContaining("after:"), readOutcome: incomplete },
        ],
      });
    },
    BOUND_MS,
  );

  test(
    "a source that its indentation would swell past the longest text is cut before it is built",
    async () => {
      const deep = `${"[".repeat(62)}${"1,".repeat(900_000)}1${"]".repeat(62)}`;
      const nested = `${"[".repeat(3)}${`${"[".repeat(59)}1${"]".repeat(59)},`.repeat(15_000)}1${"]".repeat(3)}`;
      for (const text of [deep, nested, JSON.stringify("\u0001".repeat(2_500_000))]) {
        // oxlint-disable-next-line no-await-in-loop -- one child after another, each with its own heap.
        const outcome = await child.run(
          `const { handle } = await open();
           const { parts: [{ text, truncated }] } = await record.impl.objects.source(handle, { path: ["a"], kind: "node" }, context());
           print({ length: text.length, truncated });`,
          // oxlint-disable-next-line no-await-in-loop -- the target of that child.
          await startRawTarget({ get: json(text) }),
        );
        const reason = "The text was cut at 16 MiB of characters.";
        if (outcome["truncated"] === undefined) expect(outcome["length"]).toBeLessThanOrEqual(16 * 1024 * 1024);
        else expect(outcome).toEqual({ length: 16 * 1024 * 1024, truncated: { limit: 16 * 1024 * 1024, reason } });
        if (text === deep || text === nested) expect(outcome["truncated"]).toBeDefined();
      }
    },
    BOUND_MS,
  );

  test(
    "a list whose entries share no column builds the rows asked for alone, and no more columns than are kept",
    async () => {
      const bytes = json(`[${list(30_000, (i) => `{"m${i}":1}`)}]`);
      const few = await get(bytes);
      expect(few).toMatchObject({ rows: 5, columns: 5, warnings: [expect.stringContaining("5 of 30000 rows")] });
      const many = await get(bytes, { limit: 10_000 });
      expect(many).toMatchObject({ rows: 10_000, columns: 500 });
      expect(many["warnings"]).toContainEqual(expect.stringContaining("500 of 10000 columns are shown"));
    },
    BOUND_MS,
  );

  test(
    "an object of 300,000 members, and an entry of 100,000 keys, take no time that grows with the square",
    async () => {
      const members = await get(json(`{${list(300_000, (i) => `"m${i}":1`)}}`));
      expect(members).toMatchObject({ rows: 1, columns: 500 });
      const keys = Object.fromEntries(list(100_000, (i) => `k${i}`).map((name) => [name, "v"]));
      expect(await get(rawNotification(rawJson(rawPath(["a"], keys), "{}")))).toMatchObject({ rows: 1, columns: 500 });
    },
    BOUND_MS,
  );

  test(
    "encodings by the million are refused, and those the package knows are kept once each",
    async () => {
      const opening = `const opened = await open().then(({ handle }) => ({ encodings: handle.served.encodings }), (error) => ({ refused: error.message })); print(opened);`;
      const offering = (bytes: Buffer) =>
        startRawTarget({ capabilities: Buffer.concat([held(2, bytes), held(3, "0.10.0")]) });
      expect((await child.run(opening, await offering(Buffer.alloc(15_000_000, 4))))["refused"]).toContain(REFUSED);
      const twice = await child.run(opening, await offering(Buffer.from([4, 4, 2, 77, 4, 2])));
      expect(twice["encodings"]).toEqual(["PROTO", "JSON_IETF"]);
    },
    BOUND_MS,
  );
});
