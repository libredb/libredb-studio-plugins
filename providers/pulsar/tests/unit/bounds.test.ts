/**
 * Answers as large as a server can make them, each read in a process of its own with a limit on its memory and its
 * time: what is kept is bounded by what it becomes in memory, and not by what one answer alone may be.
 */
import { expect, test } from "bun:test";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { batchOf } from "../helpers/batch";
import { after } from "../helpers/client";
import { runUnderNode } from "../helpers/node-child";
import { type FakeOptions, fakePulsar } from "../helpers/pulsar-server";

const CHILD = path.join(import.meta.dir, "..", "helpers", "bounds-child.ts");
const MIB = 1_048_576;
const BOUND_MS = 30_000;
const CHUNK = Buffer.alloc(MIB, "a");

async function child(name: string, options: FakeOptions): Promise<{ readonly outcome: string; readonly grew: number }> {
  const server = await fakePulsar(options);
  after(() => server.close());
  return (await runUnderNode(CHILD, [name, String(server.port)], { heapMiB: 512, timeoutMs: 20_000 })) as never;
}

const LARGE = "acme/shop/large";

test(
  "messages of 8 MiB, eight side by side, end the page at 64 MiB and are let go of as cells are cut",
  async () => {
    const body = Buffer.alloc(8 * MIB, "a");
    const topics = { [LARGE]: { ledgers: [["1", Array.from({ length: 40 }, () => ({ body }))]] as never } };
    const { outcome, grew } = await child("bodies", { topics });
    expect(outcome).toBe("8 rows, ended early");
    expect(grew).toBeLessThan(400);
  },
  BOUND_MS,
);

test(
  "fifty messages of a batch of a million build fifty rows",
  async () => {
    const one = batchOf([{ value: "" }]);
    const entry = { headers: { "num-batch-message": "1000000" }, body: Buffer.alloc(one.length * 1_000_000, one) };
    const { outcome, grew } = await child("batch", { topics: { [LARGE]: { ledgers: [["1", [entry]]] } } });
    expect(outcome).toBe("50 rows, whole");
    expect(grew).toBeLessThan(120);
  },
  BOUND_MS,
);

test(
  "a list of topics of just under 32 MiB is read and cut",
  async () => {
    const pad = "x".repeat(40);
    const names = Array.from({ length: 430_000 }, (_, at) => `"persistent://acme/shop/${at}${pad}"`);
    const body = Buffer.from(`[${names.join()}]`);
    expect(body.length / MIB).toBeGreaterThan(28);
    const { outcome, grew } = await child("list", {
      answers: { topics: { body }, partitioned: { body: "[]" }, scalable: { body: "[]" } },
    });
    expect(outcome).toBe("10000 topics");
    expect(grew).toBeLessThan(450);
  },
  BOUND_MS,
);

test(
  "an answer that does not end is refused by its length, and none of it is kept",
  async () => {
    let sent = 0;
    const pour = (response: ServerResponse): void => {
      for (; sent < 600 && !response.destroyed;) {
        sent += 1;
        if (!response.write(CHUNK)) return void response.once("drain", () => pour(response));
      }
      response.end();
    };
    const { outcome, grew } = await child("endless", {
      answers: {
        clusters: (_, response) => {
          response.writeHead(200, { "content-type": "application/json" });
          pour(response);
          return "stall";
        },
      },
    });
    expect(outcome).toBe("The answer is larger than 32 MiB, the most one request may take.");
    expect(sent).toBeLessThan(600);
    expect(grew).toBeLessThan(300);
  },
  BOUND_MS,
);
