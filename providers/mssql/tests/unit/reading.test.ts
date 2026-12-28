/**
 * A caller's statement as `CallerRun` reads it off an `mssql` request in stream mode: when it makes the driver wait and
 * lets it go on, what it holds of a batch, and what it tells of the batch's end. The request here is an emitter a test
 * drives itself, in the driver's order: the events of the batch, then the callback.
 */
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { ROW_QUEUE_BYTES, ROW_QUEUE_ROWS } from "@libredb/provider-sdk/calls";
import { CallerRun, type DriverRequest } from "../../src/reading";
import type { FakeCallback } from "../helpers/fake-stream";

class DrivenRequest extends EventEmitter {
  stream = false;
  arrayRowMode = false;
  /** Each `pause` and `resume` it was told, in order. */
  readonly flow: string[] = [];
  readonly sent: string[] = [];
  private callback: FakeCallback = () => {};

  query(sql: string, callback: FakeCallback): void {
    this.sent.push(`query ${sql}`);
    this.callback = callback;
  }

  batch(sql: string, callback: FakeCallback): void {
    this.sent.push(`batch ${sql}`);
    this.callback = callback;
  }

  pause(): void {
    this.flow.push("pause");
  }

  resume(): void {
    this.flow.push("resume");
  }

  cancel(): void {
    this.flow.push("cancel");
  }

  /** One result: its columns by name, then its rows. */
  result(names: readonly string[], rows: readonly unknown[] = []): void {
    this.emit(
      "recordset",
      names.map((name, index) => ({ index, name })),
    );
    for (const row of rows) this.emit("row", row);
  }

  end(...rowsAffected: number[]): void {
    this.callback(null, { rowsAffected });
  }
}

/** A run over a request the test drives, whose failures keep their words. */
function started(via: "query" | "batch" = "query") {
  const request = new DrivenRequest();
  let ends = 0;
  const run = new CallerRun(request as unknown as DriverRequest, via, "SELECT 1", () => {
    ends += 1;
  });
  return { request, run, ends: () => ends };
}

/** The message `promise` rejects with. */
async function failureOf(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => {
      throw new Error("it did not fail");
    },
    (error: Error) => error.message,
  );
}

/** A row that fills the queue on its own. */
const LARGE = ["x".repeat(ROW_QUEUE_BYTES)];

describe("the driver", () => {
  test("is asked for its rows one by one, each as its values in order", () => {
    const { request } = started("batch");

    expect([request.stream, request.arrayRowMode]).toEqual([true, true]);
    expect(request.sent).toEqual(["batch SELECT 1"]);
  });

  test("waits once the queue holds its bytes, and goes on when they are read", async () => {
    const { request, run } = started();
    request.result(["a"], [LARGE]);

    await run.firstPart();
    expect(request.flow).toEqual(["pause"]);
    expect([run.ended, run.isWhole]).toEqual([false, false]);
    expect(await run.next()).toEqual({ rows: [LARGE], done: false });
    expect(request.flow).toEqual(["pause", "resume"]);
  });

  test("waits once the queue holds its rows, however small", async () => {
    const { request, run } = started();
    request.result(
      ["a"],
      Array.from({ length: ROW_QUEUE_ROWS }, () => [1]),
    );

    await run.firstPart();

    expect(request.flow).toEqual(["pause"]);
  });

  test.each([
    ["a text, two bytes a character", "x".repeat(ROW_QUEUE_BYTES / 2)],
    ["a buffer", Buffer.alloc(ROW_QUEUE_BYTES)],
    ["the text of a FOR JSON", { 0: "x".repeat(ROW_QUEUE_BYTES / 2) }],
    ["a geography's points", { points: Array.from({ length: ROW_QUEUE_BYTES / 10 }, () => ({ x: 1, y: 2 })) }],
  ])("counts %s by what it holds", (_what, value) => {
    const { request } = started();
    request.result(
      ["a"],
      [Array.isArray(value) || Buffer.isBuffer(value) || typeof value === "string" ? [value] : value],
    );

    expect(request.flow).toEqual(["pause"]);
  });

  test("counts the place of every value, an empty text's too", () => {
    const { request } = started();
    const names = Array.from({ length: 4000 }, (_, index) => `c${index}`);
    request.result(
      names,
      Array.from({ length: Math.ceil(ROW_QUEUE_BYTES / (8 * 4000)) }, () => names.map(() => "")),
    );

    expect(request.flow).toEqual(["pause"]);
  });

  test("is not told to go on once its statement is over", async () => {
    const { request, run } = started();
    request.result(["a"], [LARGE]);
    request.emit("error", new Error("the connection ended"));
    request.end();

    expect(await failureOf(run.next())).toBe("the connection ended");
    expect(request.flow).not.toContain("resume");
  });

  test("is left waiting by a statement whose connection ended while the bytes before that were still parsed", async () => {
    const { request, run } = started();
    request.result(["a"], [LARGE]);
    await run.next();
    request.emit("error", new Error("the connection ended"));
    request.end();

    // The parser has the rest of the message, and the driver no request for its end.
    expect(request.flow).toEqual(["pause", "resume", "pause"]);
    expect(await failureOf(run.next())).toBe("the connection ended");
    expect(request.flow.at(-1)).toBe("pause");
  });

  test("is told to cancel the batch, which is over only once the driver ended it", async () => {
    const { request, run } = started();
    request.result(["a"], [LARGE]);
    let isOver = false;
    const over = run.over.then(() => {
      isOver = true;
    });

    run.cancel();
    await Promise.resolve();
    expect([request.flow, isOver]).toEqual([["pause", "cancel"], false]);
    request.emit("error", new Error("Canceled."));
    request.end();
    await over;
  });
});

describe("the end of a batch", () => {
  test("a batch that ended within its first part is held whole, as the driver would give it", async () => {
    const { request, run, ends } = started();
    request.result(["a"], [[1], [2]]);
    request.result(["b"], []);
    request.end(2, 0);

    await run.firstPart();
    const whole = await run.whole();

    expect([run.isWhole, ends()]).toEqual([true, 1]);
    expect(whole.recordsets.map((set) => [...set])).toEqual([[[1], [2]], []]);
    expect(whole.recordset).toBe(whole.recordsets[0]!);
    expect(whole.recordset?.columns).toEqual([{ index: 0, name: "a" }]);
    expect(whole.rowsAffected).toEqual([2, 0]);
  });

  test("a batch without a result has none", async () => {
    const { request, run } = started();
    // What the driver emits for a statement that only sets variables.
    request.result([]);
    request.end(3);

    await run.firstPart();

    expect(await run.whole()).toEqual({ recordset: undefined, recordsets: [], rowsAffected: [3] });
  });

  test("the count is the server's first one, or the rows' where it states none", async () => {
    for (const [counts, count] of [
      [[7, 2], 7],
      [[], 2],
    ] as const) {
      const { request, run } = started();
      request.result(["a"], [[1], [2]]);
      request.end(...counts);
      expect(run.count).toBe(count);
    }
  });

  test("the rest is read to the end with none of its rows kept", async () => {
    const { request, run } = started();
    request.result(["a"], [LARGE]);
    await run.firstPart();

    const rest = run.rest();
    for (let row = 0; row < 3; row += 1) request.emit("row", LARGE);
    expect(request.flow).toEqual(["pause", "resume"]);
    request.end(4);
    await rest;

    expect([run.ended, run.count]).toEqual([true, 4]);
  });
});

describe("a batch that fails", () => {
  test("fails with its last error once it ended, and keeps no row after the first one", async () => {
    const { request, run, ends } = started();
    request.result(["a"], [[1]]);
    request.emit("error", new Error("the first"));
    request.result(["b"], [LARGE, LARGE]);
    request.emit("error", new Error("the last"));
    expect([request.flow, ends()]).toEqual([[], 0]);
    request.end();

    expect(await failureOf(run.firstPart())).toBe("the last");
    expect([run.ended, ends()]).toEqual([false, 1]);
  });

  test("keeps nothing of what follows its error, in the first result or after it", () => {
    const { request, run } = started();
    request.result(["a"], [[1]]);
    request.emit("error", new Error("an error the batch goes on after"));
    for (let row = 0; row < 3; row += 1) request.emit("row", LARGE);
    request.result(["b"], [[1]]);

    // A row that was kept would have made the driver wait, and a result that was kept would not be left out.
    expect([request.flow, run.leftOut]).toEqual([[], 1]);
  });

  test("is told once: by the read, and not by the close after it", async () => {
    const { request, run } = started();
    request.result(["a"], [LARGE]);
    await run.firstPart();
    request.emit("error", new Error("halfway"));
    request.end();

    expect(await failureOf(run.next())).toBe("halfway");
    await run.rest();
  });

  test("is told by the close where nobody read it", async () => {
    const { request, run } = started();
    request.result(["a"], [LARGE]);
    await run.firstPart();
    const rest = run.rest();
    request.emit("error", new Error("halfway"));
    request.end();

    expect(await failureOf(rest)).toBe("halfway");
  });
});

describe("the results after the first one", () => {
  test.each([
    ["their bytes", () => [LARGE]],
    ["their rows", () => Array.from({ length: ROW_QUEUE_ROWS }, () => [1])],
  ])("are let go and counted once %s fill a queue", async (_what, rows) => {
    const { request, run } = started();
    request.result(["a"], [[1]]);
    request.result(["b"], rows());
    request.result(["c"], [[1]]);
    request.end(1);

    await run.firstPart();

    expect([run.ended, run.isWhole, run.leftOut]).toEqual([true, false, 2]);
    expect(await run.next()).toEqual({ rows: [[1]], done: true });
  });

  test("are let go once they are too many, without a row", async () => {
    const { request, run } = started();
    request.result(["a"], [[1]]);
    for (let set = 0; set < ROW_QUEUE_ROWS; set += 1) request.result(["b"]);
    request.end(1);

    expect([run.isWhole, run.leftOut]).toEqual([false, ROW_QUEUE_ROWS]);
  });

  test("are let go once the first one is read in parts", async () => {
    const { request, run } = started();
    request.result(["a"], [LARGE]);
    await run.next();
    request.result(["b"], [[1]]);
    request.end(1);

    expect([run.ended, run.isWhole, run.leftOut]).toEqual([true, false, 1]);
  });
});
