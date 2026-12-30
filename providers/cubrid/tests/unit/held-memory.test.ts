/**
 * What an answer becomes once it is read, measured under Node.js in a child process with a heap of 192 MiB: a value and
 * a row cost more than their bytes on the wire, so each read is bounded by what it takes and not by its bytes alone.
 */
import { afterEach, expect, test } from "bun:test";
import path from "node:path";
import { type Broker, type BrokerOptions, startBroker } from "../helpers/broker";
import { runUnderNode } from "../helpers/node-child";
import { cellOf, executed, int, prepared, TYPE, type WireColumn } from "../helpers/wire";

const CHILD = path.join(import.meta.dir, "..", "helpers", "held-child.ts");
let broker: Broker | undefined;
afterEach(async () => {
  await broker?.stop();
  broker = undefined;
});

async function told(call: string, options: BrokerOptions): Promise<unknown> {
  broker = await startBroker(options);
  return runUnderNode(CHILD, [String(broker.port), call], { heapMiB: 192, timeoutMs: 30_000 });
}

const TEXT: WireColumn = { name: "a", type: TYPE.varchar };
/** `count` rows of one cell from row `from` on, in the bytes of a page. */
function pageOf(count: number, from: number, cell: Buffer, last: boolean): Buffer {
  const size = 12 + cell.length;
  const rows = Buffer.alloc(size * count);
  for (let at = 0; at < count; at++) {
    rows.writeInt32BE(from + at, at * size);
    cell.copy(rows, at * size + 12);
  }
  return Buffer.concat([int(count), rows, Buffer.of(last ? 1 : 0)]);
}

/** A result of `total` rows of `cell`, `pageRows` of them in each answer. */
function endless(total: number, pageRows: number, cell: Buffer, column = TEXT): BrokerOptions {
  return {
    intercept({ fn, args }) {
      if (fn === 2) return prepared(21, [column]);
      if (fn === 3) return executed({ type: 21, total, page: pageOf(pageRows, 1, cell, false) });
      if (fn !== 8) return undefined;
      const from = args[1]?.readInt32BE() ?? 1;
      const count = Math.min(pageRows, total - from + 1);
      return Buffer.concat([int(0), pageOf(count, from, cell, from + count > total)]);
    },
  };
}

test("a read of the tree is bounded by the number of its values, and by its bytes", async () => {
  expect(await told("containers", endless(2_000_000_000, 100_000, cellOf("x")))).toBe(
    "The server's answers to this read hold more than 3000000 values together, which is more than Studio reads.",
  );
  await broker?.stop();
  const cell = cellOf("x".repeat(100_000));
  expect(await told("containers", endless(2_000_000_000, 10, cell))).toBe(
    "The server's answers to this read are larger than 64 MiB together, which is more than Studio reads.",
  );
}, 70_000);

test("a result of a million rows is read without being kept", async () => {
  expect(await told("count", endless(1_000_000, 1_000, cellOf("0123456789".repeat(20))))).toBe(1_000_000);
}, 40_000);

test("an answer whose stated length is more than a row may be is refused before it is taken", async () => {
  const column = [TEXT];
  const options: BrokerOptions = {
    intercept({ fn }) {
      if (fn === 2) return prepared(21, column);
      return fn === 3
        ? Buffer.concat([executed({ type: 21, total: 1 }), int(0), int(1), int(1), Buffer.alloc(8), int(2_000_000_000)])
        : undefined;
    },
  };
  expect(await told("refused", options)).toBe("The server's answer is not CUBRID's protocol.");
  await broker?.stop();
  expect(await told("rows", { script: () => ({ columns: column, rows: [["x"]] }) })).toBe(1);
}, 40_000);
