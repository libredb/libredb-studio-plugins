/**
 * What the reader of a result's documents (`src/reading.ts`) asks of the real driver, against a server inside the test:
 * how many documents it has each reply hold, which the driver takes for the later ones only from the options its own
 * cursors keep the number in, and each document as the bytes the server sent, which it decodes as the driver would.
 * And what a session reads through that driver of the values JavaScript has no object for.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { RowReader } from "@libredb/provider-sdk/calls";
import { BSON, type Collection, MongoClient } from "mongodb";
import * as mongodbDriver from "mongodb";
import { readMongoForAgent } from "../../src/agent-read";
import { type DocumentCursor, RAW_DOCUMENTS, RAW_VALUES, readDocuments, valuesOf } from "../../src/reading";
import { MongoDBSession } from "../../src/session";
import { REGEXP_AS_STORED, serializeMongoDocument } from "../../src/values";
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

  test("asks for a reply only when it has nothing else to answer, so what waits is not waited for", async () => {
    const collection = await serving(documents(1_500, 4_000));
    const read = await readDocuments(collection.aggregate([], RAW_DOCUMENTS), {});
    if ("rows" in read) throw new Error("the result ended with its first documents");
    /** How many rows were answered before each reply was asked for. */
    const answeredBefore: number[] = [];
    let answered = 0;
    for (let done = false; !done;) {
      const replies = server!.asked.length;
      // oxlint-disable-next-line no-await-in-loop -- a reader answers one part after another.
      const batch = await read.reader.read();
      if (server!.asked.length > replies) answeredBefore.push(answered);
      answered += batch.rows.length;
      done = batch.done;
    }
    await read.reader.close();
    const replies = server!.asked as number[];
    const sums = replies.map((_, at) => replies.slice(0, at + 1).reduce((sum, count) => sum + count));
    expect(answered).toBe(1_500);
    expect(answeredBefore).toEqual(sums.slice(0, -1));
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

test("the values of a row are held by nobody once it was answered", async () => {
  const bytes = BSON.serialize({ of: { a: 1 }, body: "x".repeat(1_000) });
  const alive: WeakRef<object>[] = [];
  const readers: RowReader[] = [];
  for (let results = 0; results < 60; results += 1) {
    let left = 1_000;
    const cursor = {
      cursorOptions: {},
      batchSize: () => undefined,
      bufferedCount: () => left,
      next: async () => (left-- > 0 ? bytes : null),
      close: async () => {},
    };
    // oxlint-disable-next-line no-await-in-loop -- one result after another.
    const read = await readDocuments(cursor, {});
    if ("rows" in read) throw new Error("the result ended with its first documents");
    readers.push(read.reader);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    for (const row of (await read.reader.read()).rows) alive.push(new WeakRef(row[0] as object));
  }
  expect(alive.length).toBeGreaterThan(60 * 200);
  await Bun.sleep(0);
  Bun.gc(true);
  expect(alive.filter((row) => row.deref() !== undefined).length).toBeLessThan(alive.length / 10);
  await Promise.all(readers.map((reader) => reader.close()));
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

  // The last date BSON holds, which Java's `new Date(Long.MAX_VALUE)` writes: its type byte is 9 where a long's is 18.
  test("with a date past JavaScript's last is answered, and the date said to be one", async () => {
    const bytes = BSON.serialize({ until: BSON.Long.MAX_VALUE, name: "never" });
    bytes[bytes.indexOf(18)] = 9;
    expect(await readOne(bytes)).toEqual({ rows: [{ until: "<Date: out of range>", name: "never" }] });
  });

  test("whose bytes do not hold together is refused in the driver's words", async () => {
    const bytes = BSON.serialize({ n: 1 });
    bytes[4] = 0x20;
    await expect(readOne(bytes)).rejects.toThrow('Detected unknown BSON type 20 for fieldname "n"');
  });

  test("is decoded whole where the connection string asks the driver for the bytes of every document", async () => {
    const nested = BSON.serialize({ of: { a: { b: 1 } } });
    expect(await readOne(nested, "?raw=true")).toEqual({ rows: [{ of: { a: { b: 1 } } }] });
  });
});

describe("a distinct", () => {
  /** One value of each kind the server answers, a list among them, which only one inside a list is. */
  const kinds: unknown[] = [
    ...[new BSON.ObjectId(), new BSON.UUID(), new Date(1_700_000_000_000), "é \u{1F600}", 7, -1.5, true, null],
    ...[
      BSON.Long.fromString("9007199254740993"),
      BSON.Decimal128.fromString("1.10"),
      new BSON.Timestamp({ t: 7, i: 1 }),
    ],
    ...[new BSON.BSONRegExp("(?i)^vip", "x"), new BSON.Code("f()", { a: 1 }), Buffer.from([1, 2, 3])],
    ...[{ a: { b: [1, { c: null }] }, "": 2 }, [1, [2]], {}, [], { $ref: "people", $id: 7 }],
  ];

  /** The rows of `cursor`'s documents, a part of them at a time, and how many each part has. */
  async function partsOf(cursor: DocumentCursor): Promise<{ rows: unknown[][]; parts: number[]; fields: string[] }> {
    const read = await readDocuments(cursor, REGEXP_AS_STORED);
    if ("rows" in read) throw new Error("the result ended with its first documents");
    const rows: unknown[][] = [];
    const parts: number[] = [];
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- a reader answers one part after another.
      const batch = await read.reader.read();
      rows.push(...batch.rows.map((row) => [...row]));
      parts.push(batch.rows.length);
      done = batch.done;
    }
    expect(await read.reader.close()).toEqual({ rowCount: rows.length });
    return { rows, parts, fields: read.fields };
  }

  test("is read as its values are asked for, each as the driver reads it", async () => {
    const values = Array.from({ length: 30_000 }, (_, at) => kinds[at] ?? `value ${at}`);
    const collection = await serving(values.map((value) => ({ "of.these": value })));
    const { rows, parts, fields } = await partsOf(
      valuesOf(await collection.distinct("of.these", {}, RAW_VALUES), "of.these"),
    );
    expect(fields).toEqual(["of.these"]);
    expect(rows).toEqual(
      (await collection.distinct("of.these", {}, REGEXP_AS_STORED)).map((value) => [
        serializeMongoDocument({ value }).value,
      ]),
    );
    expect(Math.max(...parts)).toBeLessThanOrEqual(10_000);
  });

  test("of as many values as one reply holds takes little more memory than their bytes", async () => {
    // Made all at once, they do not fit the child, and would take their memory from this process.
    const document = { ref: new BSON.ObjectId() };
    server = await documentServer(Array.from({ length: 780_000 }, () => document));
    const { outputs } = await Bun.build({
      entrypoints: [`${import.meta.dir}/../helpers/large-distinct.ts`],
      target: "node",
    });
    const child = Bun.spawn(["node", "--max-old-space-size=96", "--input-type=module", "-", `${server.port}`], {
      stdin: outputs[0]!,
      stderr: "ignore",
      timeout: 30_000,
    });
    expect(await new Response(child.stdout).text()).toBe(JSON.stringify({ values: 780_000, last: document.ref }));
  });

  test("whose values do not hold together ends in the driver's words", async () => {
    const collection = await serving([{ of: "abc" }, { of: "def" }]);
    /** What is read of the list with `byte` at `at`: its length comes first, then a value's type, name and length. */
    const read = async (at: number, byte: number) => {
      const list = (await collection.distinct("of", {}, RAW_VALUES)) as unknown as Uint8Array;
      list[at] = byte;
      return readDocuments(valuesOf(list, "of"), {});
    };
    expect(await read(4, 0x02)).toEqual({ rows: [{ of: "abc" }, { of: "def" }] });
    await expect(read(4, 0x20)).rejects.toThrow('Detected unknown BSON type 20 for fieldname "of"');
    await expect(read(7, 3)).rejects.toThrow("corrupt object bson");
    await expect(read(7, 0x7f)).rejects.toThrow("bad string length in bson");
    await expect(read(10, 0xff)).rejects.toThrow("bad string length in bson");
  });

  test.each(["constructor", "toString"])(
    "of a field named %s is read as any other, and so is a find of it",
    async (field) => {
      const document = { _id: 1, [field]: [[{ a: 1 }]] };
      const collection = await serving([document]);
      const options = collection.bsonOptions;
      expect(await readDocuments(valuesOf(await collection.distinct(field, {}, RAW_VALUES), field), options)).toEqual({
        rows: [{ [field]: [[{ a: 1 }]] }],
      });
      expect(await readDocuments(collection.find({}, RAW_DOCUMENTS) as DocumentCursor, options)).toEqual({
        rows: [document],
      });
    },
  );

  test("that the server answered with no list of values is refused as its fault", () => {
    for (const answered of [undefined, null, ["a"], { 0: "a" }]) {
      expect(() => valuesOf(answered, "of")).toThrow("The server answered the distinct with no list of values");
    }
  });
});

describe("a regular expression", () => {
  /** One with option letters BSON does not name, which the server stores and its older shell, `mongo`, writes. */
  function withLetters(source: string, letters: string): BSON.BSONRegExp {
    const stored = new BSON.BSONRegExp(source);
    stored.options = letters;
    return stored;
  }

  // `(?i)` is PCRE's, which MongoDB runs, and JavaScript has neither it nor the option `x`.
  const pattern = new BSON.BSONRegExp("(?i)^vip", "sx");
  const rules = [
    { _id: 1, name: "a rule", pattern },
    { _id: 2, name: "an old one", pattern: withLetters("^vip", "gy") },
    { _id: 3, name: "beside them", pattern: "" },
  ];
  const shown = [
    { _id: 1, name: "a rule", pattern: "/(?i)^vip/sx" },
    { _id: 2, name: "an old one", pattern: "/^vip/gy" },
    { _id: 3, name: "beside them", pattern: "" },
  ];
  /** A database whose views and validation rules hold the same ones. */
  const catalog = rules.flatMap(({ pattern: code }, at) => [
    { name: `view${at}`, type: "view", options: { viewOn: "things", pipeline: [{ $match: { code } }] } },
    { name: `ruled${at}`, type: "collection", options: { validator: { code } } },
  ]);

  /** What `ask` answers of a session on a server that holds `documents` and `catalog`. */
  async function asked<Answer>(
    ask: (session: MongoDBSession) => Promise<Answer>,
    documents: readonly BSON.Document[] = rules,
  ): Promise<Answer> {
    server = await documentServer(documents, catalog);
    const pool = { min: 0, max: 1, idleTimeout: 30_000, acquireTimeout: 5_000 };
    const connection = { host: "127.0.0.1", port: server.port, database: "shop" };
    const session = new MongoDBSession(connection, { pool, queryTimeout: 5_000 }, {}, mongodbDriver);
    await session.connect();
    try {
      return await ask(session);
    } finally {
      await session.disconnect();
    }
  }

  test.each([
    ["find", {}, shown],
    ["aggregate", { pipeline: [] }, shown],
    ["findOne", {}, shown.slice(0, 1)],
    ["distinct", { field: "pattern" }, shown.map(({ pattern }) => ({ pattern }))],
  ])("is answered by %s as the server holds it, with what is beside it", async (operation, more, rows) => {
    const statement = JSON.stringify({ collection: "rules", operation, ...more });
    expect((await asked((session) => session.query(statement))).rows).toEqual(rows);
  });

  test("leaves the views and the collections of its database listed, and a view's source holds it", async () => {
    const names = async (kind: string) =>
      (await asked((session) => session.listObjects(["shop"], kind))).map(({ path }) => path.at(-1));
    expect(await names("view")).toEqual(["view0", "view1", "view2"]);
    expect(await names("collection")).toEqual(["ruled0", "ruled1", "ruled2"]);
    const source = async (view: string) => {
      const [part] = (await asked((session) => session.readObjectSource(["shop", view], "view"))).parts;
      if (part === undefined || !("text" in part)) throw new Error("the view has no text");
      return JSON.parse(part.text).pipeline[0].$match.code.$regularExpression;
    };
    expect(await source("view0")).toEqual({ pattern: "(?i)^vip", options: "sx" });
    expect(await source("view1")).toEqual({ pattern: "^vip", options: "gy" });
  });

  test("leaves the operations listed that run with one", async () => {
    const running = rules.map((filter) => JSON.stringify({ find: "things", filter }));
    expect((await asked((session) => session.getActiveSessions())).map(({ query }) => query)).toEqual(running);
    expect((await asked((session) => session.getHealth())).activeSessions.map(({ query }) => query)).toEqual(running);
  });

  test("leaves the slow operations listed that ran with one", async () => {
    const profiled = rules.map((filter, at) => ({ op: "query", millis: at, command: { find: "things", filter } }));
    const ran = profiled.map(({ command }) => JSON.stringify(command));
    expect((await asked((session) => session.getSlowQueries(), profiled)).map(({ query }) => query)).toEqual(ran);
    const { slowQueries } = await asked((session) => session.getHealth(), profiled);
    expect(slowQueries.map(({ query }) => query)).toEqual(ran);
  });

  test("is answered by the agent's distinct, and leaves the plan of one that filters by it", async () => {
    const collection = await serving(rules);
    const read = (mode: "execute" | "estimate-plan") =>
      readMongoForAgent(
        client!,
        collection.dbName,
        { collection: collection.collectionName, operation: "distinct", field: "pattern", filter: { name: pattern } },
        { statementTimeoutMs: 5_000, maxResultRows: 10, maxResultBytes: 65_536 },
        mode,
      );
    expect((await read("execute")).rows).toEqual(shown.map(({ pattern }) => ({ pattern })));
    expect((await read("estimate-plan")).rows).toEqual([{ queryPlanner: { winningPlan: { stage: "SCAN" } } }]);
  });

  // A `$regularExpression` of a statement is still held to BSON's six letters, by the driver, before anything is sent.
  test("that a statement writes with a letter BSON does not name is refused by name", async () => {
    const written = { $regularExpression: { pattern: "^vip", options: "g" } };
    const statement = JSON.stringify({ collection: "rules", operation: "find", filter: { pattern: written } });
    await expect(asked((session) => session.query(statement))).rejects.toThrow(
      "The regular expression option [g] is not supported",
    );
  });
});
