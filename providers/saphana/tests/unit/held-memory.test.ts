/**
 * What an answer becomes once it is read, measured under Node.js in a child process with 256 MiB: a value, a row and a
 * column cost more than their bytes on the wire, so each is bounded by what it takes and not by its bytes alone.
 */
import { afterEach, expect, test } from "bun:test";
import path from "node:path";
import { fetchSizeOf, type HanaServer, type HanaServerOptions, startHanaServer } from "../helpers/hana-server";
import { runUnderNode } from "../helpers/node-child";
import { columnsPart, ints, long, type ReceivedRequest, short, TYPE, type WirePart } from "../helpers/wire";

const CHILD = path.join(import.meta.dir, "..", "helpers", "held-child.ts");
const FETCH = 71;

let server: HanaServer | undefined;
afterEach(async () => {
  await server?.stop();
  server = undefined;
});

async function told(call: string, answer: HanaServerOptions["answer"]): Promise<string> {
  server = await startHanaServer(answer === undefined ? {} : { answer });
  const said = await runUnderNode(CHILD, [String(server.port), call], { heapMiB: 256, timeoutMs: 20_000 });
  const { message, peakMiB } = said as { message: string; peakMiB: number };
  // Node.js itself takes about 60 MiB of it.
  expect([call, peakMiB < 420]).toEqual([call, true]);
  return message;
}

const cursor: WirePart = { kind: 13, count: 1, body: long(1) };
const rows = (count: number, row: Buffer): WirePart => ({
  kind: 5,
  count,
  body: Buffer.alloc(count * row.length, row),
  attributes: 0,
});

/** A cursor without an end, whose every row is `row`. */
const endless = (columns: WirePart, row: Buffer) => (request: ReceivedRequest) =>
  request.type === FETCH ? [rows(fetchSizeOf(request), row)] : [columns, cursor, rows(32, row)];

const texts = (count: number) => columnsPart(Array.from({ length: count }, () => ({ name: "A", type: TYPE.nvarchar })));
const TOO_MANY =
  "The server's answers to this read hold more than 3000000 values together, which is more than Studio reads.";

test("the rows of a read of the tree are bounded by their number too, not by their bytes alone", async () => {
  expect(await told("containers", endless(texts(1), Buffer.of(255)))).toBe(TOO_MANY);
  await server?.stop();
  expect(await told("list", endless(texts(2), Buffer.of(1, 0x41, 255)))).toBe(TOO_MANY);
}, 40_000);

test("the columns of every result of an answer are bounded together, and names may share their bytes", async () => {
  const fact = Buffer.concat([Buffer.of(2, TYPE.nvarchar), short(0), short(10), short(0), ints(-1, -1, -1)]);
  const facts = Array.from({ length: 4_096 }, (_, index) => Buffer.concat([fact, ints(index % 255)]));
  const shared = { kind: 48, count: 4_096, body: Buffer.concat([...facts, Buffer.alloc(600, 0xf0)]) };
  const sets = Array.from({ length: 330 }, () => [shared, cursor]).flat();
  expect(await told("execute", () => sets)).toBe(
    "The results of this statement have more than 16384 columns together, which is more than Studio reads.",
  );
}, 40_000);

test("a DECIMAL with an exponent far from 0 stays as short as its digits", async () => {
  const cell = Buffer.alloc(16);
  // 1E-6111, its exponent in the 14 bits behind the sign.
  cell.writeBigUInt64LE(BigInt(6_176 - 6_111) << BigInt(49), 8);
  cell[0] = 1;
  const total = 200_000;
  let left = total;
  const column = columnsPart([{ name: "A", type: 5, length: 34, scale: 32_767 }]);
  const said = await told("rows", (request) => {
    const count = Math.min(request.type === FETCH ? fetchSizeOf(request) : 32, left);
    left -= count;
    const part = { ...rows(count, cell), attributes: left === 0 ? 17 : 0 };
    return request.type === FETCH ? [part] : [column, cursor, part];
  });
  expect(said).toBe(`${total} rows, the longest value 7`);
}, 40_000);
