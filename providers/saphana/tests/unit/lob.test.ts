/** Large objects: the pieces each is read in, what its server counts, and what is told or refused before one is read. */
import { afterEach, expect, test } from "bun:test";
import { LOB_MAX_BYTES } from "../../src/result";
import { toCesu } from "../../src/cesu";
import { type HanaServer, pieceAnswer, pieceOf, startHanaServer } from "../helpers/hana-server";
import { type Opened, opened, refusalOf, rowsOf } from "../helpers/served";
import { resultSet, TYPE, type WireLong } from "../helpers/wire";

const READ_LOB = 16;
const ends: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- a connection is closed before its server.
  for (const end of ends.splice(0).toReversed()) await end();
});

/** Halves of a character over U+FFFF count as one each, as the server counts them. */
const units = (bytes: Buffer): number => bytes.filter((byte) => (byte & 0xc0) !== 0x80).length;

/** The bytes from the unit `offset`, counted from 1, `length` units long. */
function unitsOf(bytes: Buffer, offset: number, length: number): Buffer {
  const starts = Array.from(bytes.keys()).filter((at) => ((bytes[at] as number) & 0xc0) !== 0x80);
  return bytes.subarray(starts[offset - 1] ?? bytes.length, starts[offset - 1 + length] ?? bytes.length);
}

interface Served {
  readonly type: number;
  readonly bytes: Buffer;
  /** How much of it comes with the row. */
  readonly first: number;
  /** The most one answer holds of it. */
  readonly most?: number;
}

/** A row with these objects, whose rest is served in pieces. A CLOB is counted in bytes, as the server counts it. */
async function serving(...objects: readonly Served[]): Promise<{ server: HanaServer; on: Opened }> {
  const isText = ({ type }: Served): boolean => type === TYPE.nclob || type === TYPE.text;
  const cells = objects.map((object, index): WireLong => {
    const { bytes, first } = object;
    const start = isText(object) ? unitsOf(bytes, 1, first) : bytes.subarray(0, first);
    return { characters: isText(object) ? units(bytes) : 0, bytes: bytes.length, locator: index, first: start };
  });
  const columns = objects.map(({ type }, index) => ({ name: `L${index}`, type }));
  const server = await startHanaServer({
    answer(request) {
      if (request.type !== READ_LOB) return resultSet(columns, [cells]);
      const { locator, offset, length } = pieceOf(request);
      const object = objects[locator] as Served;
      const size = Math.min(length, object.most ?? length);
      return pieceAnswer(
        isText(object) ? unitsOf(object.bytes, offset, size) : object.bytes.subarray(offset - 1, offset - 1 + size),
      );
    },
  });
  ends.push(() => server.stop());
  const on = await opened(server.port);
  ends.push(() => on.close());
  return { server, on };
}

test("a text is read by its characters and bytes by their number, in as many pieces as the server gives", async () => {
  const text = "é😀x".repeat(1_000);
  const bytes = Buffer.from(Array.from({ length: 3_000 }, (_, index) => index % 256));
  for (const type of [TYPE.nclob, TYPE.clob, TYPE.text]) {
    // oxlint-disable-next-line no-await-in-loop -- each type is its own server.
    const { on } = await serving(
      { type, bytes: toCesu(text), first: 1_024, most: 777 },
      { type: TYPE.blob, bytes, first: 1_024, most: 500 },
    );
    // oxlint-disable-next-line no-await-in-loop -- each type is its own server.
    expect(await on.rows("SELECT * FROM T")).toEqual([[text, `\\x${bytes.toString("hex")}`]]);
  }
});

test("a small one asks for nothing more", async () => {
  const { server, on } = await serving({ type: TYPE.nclob, bytes: Buffer.from("whole"), first: 5 });
  expect(await on.rows("SELECT * FROM T")).toEqual([["whole"]]);
  expect(server.requests.some(({ type }) => type === READ_LOB)).toBe(false);
});

test("the size of a large one is told before it is read", async () => {
  const bytes = Buffer.alloc(2_500_000, "x");
  const { server, on } = await serving({ type: TYPE.nclob, bytes, first: 1_024 });
  const { results } = await on.execute("SELECT * FROM T");
  const pull = { maxRows: 10, maxBytes: 100_000_000, measure: () => 1, readsNextRowBytes: true } as const;
  expect(await results[0]?.next(pull)).toMatchObject({ rows: [], nextRowBytes: bytes.length });
  expect(server.requests.some(({ type }) => type === READ_LOB)).toBe(false);
  expect((await rowsOf(results[0]))[0]?.[0]).toHaveLength(bytes.length);
});

test("one of more than 16 MiB is refused by its column, and nothing of it is read", async () => {
  const { server, on } = await serving({ type: TYPE.blob, bytes: Buffer.alloc(LOB_MAX_BYTES + 1), first: 10 });
  const { results } = await on.execute("SELECT * FROM T");
  expect((await refusalOf(rowsOf(results[0]))).message).toBe(
    "Column L0 holds a value of 16.1 MiB, more than Studio reads. Select a part of it with SUBSTRING.",
  );
  expect(server.requests.some(({ type }) => type === READ_LOB)).toBe(false);
});

/** A row of large objects of these sizes as the server states them, of which one byte is there. */
async function stated(...objects: readonly { readonly type: number; readonly bytes: number }[]) {
  const columns = objects.map(({ type }, index) => ({ name: `L${index}`, type }));
  const cells = objects.map(({ bytes }) => ({ characters: bytes, bytes, locator: 1, first: Buffer.from("x") }));
  const server = await startHanaServer({ answer: () => resultSet(columns, [cells]) });
  ends.push(() => server.stop());
  const on = await opened(server.port);
  ends.push(() => on.close());
  const [source] = (await on.execute("SELECT * FROM T")).results;
  const next = () =>
    source?.next({ maxRows: 10, maxBytes: 100_000_000, measure: () => 1, readsNextRowBytes: true }) as Promise<unknown>;
  return { server, next };
}

test("the bounds are 16 MiB for a text, and what a row's objects come to together, bytes as their digits", async () => {
  const MiB = 1024 * 1024;
  const text = (bytes: number) => ({ type: TYPE.nclob, bytes });
  const bytes = (count: number) => ({ type: TYPE.blob, bytes: count });
  expect(await (await stated(text(16 * MiB))).next()).toMatchObject({ nextRowBytes: 16 * MiB });
  expect(await (await stated(bytes(3_000_000))).next()).toMatchObject({ nextRowBytes: 6_000_000 });
  const long = await stated(text(16 * MiB + 1));
  expect((await refusalOf(long.next())).message).toStartWith("Column L0 holds a value of 16.1 MiB");
  const many = await stated(...Array.from({ length: 5 }, () => text(15 * MiB)));
  expect((await refusalOf(many.next())).message).toStartWith("The large values of one row, up to column L");
  for (const { server } of [long, many]) expect(server.requests.some(({ type }) => type === READ_LOB)).toBe(false);
});

test("a server that sends an empty piece, or more than it stated, is not read on", async () => {
  for (const piece of [Buffer.alloc(0), Buffer.alloc(5_000, "x")]) {
    // oxlint-disable-next-line no-await-in-loop -- each piece is its own server.
    const server = await startHanaServer({
      answer: ({ type }) =>
        type === READ_LOB
          ? pieceAnswer(piece)
          : resultSet(
              [{ name: "L", type: TYPE.nclob }],
              [[{ characters: 3_000, bytes: 3_000, locator: 1, first: Buffer.from("x") }]],
            ),
    });
    ends.push(() => server.stop());
    // oxlint-disable-next-line no-await-in-loop -- each piece is its own server.
    const on = await opened(server.port);
    ends.push(() => on.close());
    // oxlint-disable-next-line no-await-in-loop -- each piece is its own server.
    const { results } = await on.execute("SELECT L FROM T");
    // oxlint-disable-next-line no-await-in-loop -- each piece is its own server.
    expect((await refusalOf(rowsOf(results[0]))).kind).toBe("connection");
  }
});
