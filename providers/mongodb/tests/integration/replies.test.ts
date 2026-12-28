/**
 * What the reader of a result's documents (`src/reading.ts`) asks of the real driver, against a server inside the test:
 * how many documents it has each reply hold, which the driver takes for the later ones only from the options its own
 * cursors keep the number in, and each document as the bytes the server sent, which it decodes as the driver would.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { BSON, type Collection, MongoClient } from "mongodb";
import { type DocumentCursor, RAW_DOCUMENTS, readDocuments } from "../../src/reading";
import { type DocumentServer, documentServer } from "../helpers/wire-server";

const MIB = 1_048_576;

/** What the driver keeps beside the bytes of a taken document that has `members` of them, as `src/reading.ts` states. */
const indexOf = (members: number): number => 800 + members * 100;

let server: DocumentServer | undefined;
let client: MongoClient | undefined;

afterEach(async () => {
  await client?.close(true);
  await server?.close();
});

/** `count` documents of about `bytes` each, numbered from `from`; they share one text. */
function documents(count: number, bytes: number, from = 0): BSON.Document[] {
  const body = "x".repeat(bytes);
  return Array.from({ length: count }, (_, at) => ({ _id: from + at, body }));
}

const sizeOf = (document: BSON.Document): number => BSON.calculateObjectSize(document);

/** What `document` takes in the driver once it was taken. */
const heldFor = (document: BSON.Document): number => sizeOf(document) + indexOf(Object.keys(document).length);

/** The collection a test's cursors are opened on, of a server that serves `served`. */
async function serving(served: readonly BSON.Document[]): Promise<Collection> {
  server = await documentServer(served);
  client = new MongoClient(`mongodb://127.0.0.1:${server.port}/`, { serverSelectionTimeoutMS: 5_000 });
  return client.db("shop").collection("things");
}

/** How many documents `cursor` answers, read to its end as a page without a bound reads it. */
async function readAll(cursor: DocumentCursor): Promise<number> {
  const read = await readDocuments(cursor, {});
  if ("rows" in read) return read.rows.length;
  let count = 0;
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- a reader answers one part after another.
    const batch = await read.reader.read();
    count += batch.rows.length;
    done = batch.done;
  }
  await read.reader.close();
  return count;
}

describe("a result read as its rows are asked for", () => {
  test("asks first for the server's own number, so a command that answers no more takes one reply", async () => {
    const collection = await serving(documents(100, 200));

    expect(await readAll(collection.find({}, RAW_DOCUMENTS).limit(100))).toBe(100);
    expect(server?.asked).toEqual([101]);
    expect(server?.killed()).toBe(0);
  });

  test.each([
    ["no member at all", {}],
    ["its key alone", { _id: 1 }],
    ["a line of text", { _id: 1, body: "x".repeat(200) }],
    ["a hundred numbers", Object.fromEntries(Array.from({ length: 100 }, (_, at) => [`n${at}`, at]))],
    ["a page of text", { _id: 1, body: "x".repeat(8_000) }],
  ])("asks next for as many documents as take a MiB in the driver, its index of them included: %s", async (_, one) => {
    const served = Array.from({ length: 12_000 }, () => one);
    const collection = await serving(served);

    const read = await readDocuments(collection.aggregate([], RAW_DOCUMENTS), {});
    if ("rows" in read) throw new Error("the result ended with its first documents");
    while (server!.asked.length < 2) {
      // oxlint-disable-next-line no-await-in-loop -- a reader answers one part after another.
      await read.reader.read();
    }
    await read.reader.close();
    const [first, second = 0] = server!.asked;
    expect(first).toBe(101);
    expect(second * heldFor(one)).toBeLessThanOrEqual(MIB);
    expect((second + 1) * heldFor(one)).toBeGreaterThan(MIB);
  });

  test("asks for more at a time the more of the result was read, up to 4 MiB, so a large one takes few round trips", async () => {
    const served = documents(3_000, 8_000);
    const collection = await serving(served);

    expect(await readAll(collection.aggregate([], RAW_DOCUMENTS))).toBe(served.length);
    const [, ...later] = server!.asked as number[];
    const [size, held] = [sizeOf(served[0]!), heldFor(served[0]!)];
    // Of each reply after the first: how much the documents before it hold, and how much it was asked to hold.
    let documentsBefore = 101;
    for (const asked of later) {
      const most = Math.min(Math.max(documentsBefore * size, MIB), 4 * MIB);
      expect(asked).toBe(Math.floor(most / held));
      documentsBefore += asked;
    }
    expect(later.at(0)).toBe(Math.floor(MIB / held));
    expect(later.at(-1)).toBe(Math.floor((4 * MIB) / held));
    expect(later.length).toBeLessThan(15);
  });

  test("asks for one that is larger than any reply is to be by itself", async () => {
    const served = documents(12, 5 * MIB);
    const collection = await serving(served);

    expect(await readAll(collection.aggregate([], RAW_DOCUMENTS))).toBe(12);
    // The server alone holds the first reply, to 16 MiB: three of them.
    expect(server?.asked).toEqual([101, ...Array.from({ length: 9 }, () => 1)]);
  });

  test("sizes each reply by the one before it alone, so large documents after small ones are asked for a few at a time", async () => {
    const [small, large] = [documents(5_000, 50), documents(500, 100_000, 5_000)];
    const collection = await serving([...small, ...large]);

    expect(await readAll(collection.aggregate([], RAW_DOCUMENTS))).toBe(5_500);
    const asked = server!.asked as number[];
    // The last reply that begins with small ones holds large ones too, as many as the server puts in 16 MiB, and the
    // mean of that reply is neither's size; every reply after the next one holds large ones alone.
    const manyAtATime = asked.filter((count) => count > 900);
    expect(manyAtATime.length).toBe(6);
    const [mixed = 0, ...later] = asked.slice(1 + manyAtATime.length);
    const each = Math.floor((4 * MIB) / heldFor(large[0]!));
    expect(mixed).toBeGreaterThan(each);
    expect(later.length).toBeGreaterThan(3);
    expect(new Set(later)).toEqual(new Set([each]));
  });

  test("leaves the limit of a find to the driver, which asks its last reply for what is left of it", async () => {
    const served = documents(1_000, 1_000);
    const collection = await serving(served);
    const fitting = Math.floor(MIB / heldFor(served[0]!));

    expect(await readAll(collection.find({}, RAW_DOCUMENTS).limit(900))).toBe(900);
    expect(server?.asked).toEqual([101, fitting, 900 - 101 - fitting]);
  });
});

describe("a document", () => {
  /** What `readDocuments` answers of one document of `bytes`, of a collection opened with `parameters` in its address. */
  const readOne = (bytes: Uint8Array, parameters = "") => {
    const documents = [bytes];
    const cursor = {
      cursorOptions: {},
      batchSize: () => undefined,
      bufferedCount: () => documents.length,
      next: async () => documents.shift() ?? null,
      close: async () => {},
    };
    const collection = new MongoClient(`mongodb://127.0.0.1/shop${parameters}`).db().collection("things");
    return readDocuments(cursor, collection.bsonOptions);
  };

  test("is decoded as the connection string asks, as the driver decodes one itself", async () => {
    const bytes = BSON.serialize({ text: "a?c" });
    bytes[bytes.indexOf("?".charCodeAt(0))] = 0xff;
    await expect(readOne(bytes)).rejects.toThrow("Invalid UTF-8 string in BSON document");
    expect(await readOne(bytes, "?enableUtf8Validation=false")).toEqual({ rows: [{ text: "a\ufffdc" }] });

    const long = BSON.serialize({ n: BSON.Long.fromNumber(5) });
    expect(await readOne(long)).toEqual({ rows: [{ n: 5 }] });
    expect(await readOne(long, "?promoteLongs=false")).toEqual({ rows: [{ n: "5" }] });
  });

  test("is decoded whole where the connection string asks the driver for the bytes of every document", async () => {
    const nested = BSON.serialize({ of: { a: { b: 1 } } });
    expect(await readOne(nested, "?raw=true")).toEqual({ rows: [{ of: { a: { b: 1 } } }] });
  });
});
