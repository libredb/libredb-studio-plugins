/** One run over a server of this process: what is sent, what is answered while it comes, and what only at its end. */
import { afterEach, describe, expect, test } from "bun:test";
import type { WireResponse } from "../../src/frames";
import type { WireValue } from "../../src/wire-value";
import {
  begin,
  end,
  failed,
  inBlock,
  int,
  NONE,
  one,
  record,
  rows,
  startServer,
  Status,
  type Step,
  stopServers,
  text,
  whole,
  until,
} from "../helpers/fake-server";
import {
  answered,
  bare,
  callContext,
  connectionTo,
  impl,
  openContext,
  refusalOf,
  rejection,
  run,
  serve,
} from "../helpers/served";

afterEach(stopServers);

const counts = (from: number, to: number): WireValue[] =>
  Array.from({ length: to - from }, (_, at) => record({ n: int(from + at) }));

/** A list of `count` records in parts of `size`. */
function listOf(count: number, size: number, index = 0): WireResponse[] {
  const parts = Math.max(1, Math.ceil(count / size));
  return Array.from({ length: parts }, (_, part) =>
    rows(index, counts(part * size, Math.min(count, (part + 1) * size)), { part, last: part === parts - 1 }),
  );
}

const on = (steps: readonly Step[], opening: Parameters<typeof serve>[1] = {}) => serve(() => steps, opening);

describe("what is sent", () => {
  test("is the text as typed, with the sign-in and the connection's place", async () => {
    const { server, session } = await on(whole([int(1)]));
    await answered(await run(session, "SELECT * FROM a -- x"));
    expect(server.received).toEqual([
      {
        call: "Query",
        text: "SELECT * FROM a -- x",
        metadata: { authorization: expect.stringMatching(/^Basic /), "surreal-ns": "t", "surreal-db": "t" },
      },
    ]);
  });

  test("runs where a leading USE says, without the USE", async () => {
    const { server, session } = await on(whole([int(1)]));
    await answered(await run(session, "USE NS a;\nSELECT * FROM b"));
    expect(server.received[0]?.text).toBe("         \nSELECT * FROM b");
    expect(server.received[0]?.metadata).toMatchObject({ "surreal-ns": "a" });
    expect(server.received[0]?.metadata).not.toHaveProperty("surreal-db");
  });

  test("on a read-only connection stands in the server's own transaction from 4.0 on, and alone before", async () => {
    const newer = await on(inBlock([int(1)]), { readOnly: true });
    expect((await answered(await run(newer.session, "SELECT * FROM a -- x"))).results[0]?.rows).toEqual([{ value: 1 }]);
    expect(newer.server.received[0]?.text).toBe("BEGIN READ ONLY;\nSELECT * FROM a -- x\n;COMMIT");
    const older = await on(whole([int(1)]), { readOnly: true, version: "3.3.5" });
    await answered(await run(older.session, "SELECT * FROM a"));
    expect(older.server.received[0]?.text).toBe("SELECT * FROM a");
  });

  test("either of the two marks of a read-only connection holds a text to the check", async () => {
    const { port } = await startServer({ query: () => whole(int(1)) });
    for (const marks of [{ readOnly: true }, { refuseWrites: true }]) {
      const context = openContext(connectionTo(port));
      // oxlint-disable-next-line no-await-in-loop -- one session after the other on one server.
      const { handle } = await bare.open({ ...context, policy: { ...context.policy, ...marks } });
      const request = { statement: "DELETE a", page: { limit: 1, offset: 0 } };
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const refused = refusalOf(await rejection(bare.console!.execute!(handle, request, callContext())));
      expect(refused.message).toContain("DELETE is not a read.");
    }
  });

  test.each([
    ["DELETE a", "DELETE is not a read."],
    ["", "The editor holds no statement. Nothing was sent."],
    ["-- a\n;;", "The editor holds no statement. Nothing was sent."],
    ["x".repeat(1_048_577), "The text is larger than 1 MiB"],
    ["SELECT '\ud800'", "half of a character"],
    ["USE NS a", "USE is not a read."],
  ])("is nothing for a text that is refused: %#", async (statement, words) => {
    const { server, session } = await on(whole([int(1)]), { readOnly: true });
    const refusal = refusalOf(await rejection(run(session, statement)));
    expect(refusal).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
    expect(refusal.message).toContain(words);
    expect(server.received).toEqual([]);
  });
});

describe("one read", () => {
  test("is answered while its rows come, with columns as they are met", async () => {
    const steps = [
      begin(1),
      rows(0, [record({ a: int(1) })], { last: false }),
      rows(0, [record({ b: int(2) })], { part: 1 }),
      end(1),
    ];
    const { session } = await on(steps);
    const answer = await run(session, "SELECT * FROM a");
    expect(answer.results[0]?.columns.map(({ name }) => name)).toEqual(["a"]);
    expect(await answered(answer)).toMatchObject({
      results: [{ columns: [{ name: "a" }, { name: "b" }], rows: [{ a: 1 }, { b: 2 }], rowCount: 2 }],
      warnings: [],
      pageApplied: true,
    });
  });

  test.each([
    ["inside one part", 3, 4],
    ["over two parts", 8, 4],
    ["at the edges of a part", 10, 10],
    ["over more than two parts", 5, 22],
  ])("a page %s holds the rows of its place, and ends the call", async (_, offset, limit) => {
    const { server, session } = await on([begin(1), ...listOf(1_000, 10), "hold"]);
    const answer = await answered(await run(session, "SELECT * FROM a", { page: { offset, limit } }));
    expect(answer.results[0]?.rows).toEqual(Array.from({ length: limit }, (__, at) => ({ n: offset + at })));
    expect(answer.results[0]?.rowCount).toBeUndefined();
    await until(() => server.cancelled() > 0);
    expect(server.cancelled()).toBe(1);
  });

  test.each([
    ["the first rows", 5],
    ["later ones", 15],
  ])("a page that is full with %s ends the call before the result is closed", async (_, limit) => {
    const { server, session } = await on([begin(1), ...listOf(1_000, 10), "hold"]);
    const answer = await run(session, "SELECT * FROM a", { page: { offset: 0, limit } });
    const [source] = answer.results;
    if (source === undefined) throw new Error("no result");
    const bounds = { maxRows: 1_000, maxBytes: 1_000_000, measure: () => 1 };
    let done = false;
    // oxlint-disable-next-line no-await-in-loop -- the host pulls one batch after the other.
    while (!done) ({ done } = await source.next(bounds));
    await until(() => server.cancelled() > 0);
    expect(server.cancelled()).toBe(1);
  });

  test("a page behind the end is empty and counts nothing", async () => {
    const { session } = await on([begin(1), ...listOf(5, 10), end(1)]);
    const answer = await answered(await run(session, "SELECT * FROM a", { page: { offset: 10, limit: 5 } }));
    expect(answer.results[0]).toEqual({ columns: [], rows: [], rowCount: undefined });
  });

  test("without a page is read to its end", async () => {
    const { session } = await on([begin(1), ...listOf(1_000, 100), end(1)]);
    const answer = await run(session, "SELECT * FROM a", { page: { unlimited: true } });
    expect((await answered(answer)).results[0]).toMatchObject({ rowCount: 1_000 });
  });

  test("an error behind its rows is the result's failure", async () => {
    const { session } = await on([begin(1), rows(0, [int(1)], { last: false }), failed(0, "late"), end(1)]);
    const answer = await run(session, "SELECT * FROM a");
    expect(refusalOf(await rejection(answered(answer)))).toMatchObject({ kind: "query", message: "late." });
  });

  test("an error in the place of its rows is the run's", async () => {
    const { session } = await on([begin(1), failed(0, "a fault"), end(1)]);
    expect(refusalOf(await rejection(run(session, "SELECT * FROM a")))).toMatchObject({
      kind: "query",
      message: "a fault.",
    });
  });

  test("a result that is closed early ends the call", async () => {
    const { server, session } = await on([begin(1), rows(0, [int(1)], { last: false }), "hold"]);
    const answer = await run(session, "SELECT * FROM a", { runId: "one" });
    await answer.results[0]?.close();
    await until(() => server.cancelled() > 0);
    expect(server.cancelled()).toBe(1);
    expect(await impl.console.cancel?.(session, { runId: "one" }, callContext())).toEqual({ cancelled: false });
  });
});

describe("one value", () => {
  test.each<[string, WireValue, object]>([
    [
      "an object is one row of its members",
      record({ a: int(1) }),
      { rows: [{ a: 1 }], columns: [{ name: "a", type: "int" }] },
    ],
    [
      "another value stands under value",
      text("x"),
      { rows: [{ value: "x" }], columns: [{ name: "value", type: "string" }] },
    ],
  ])("%s", async (_, value, result) => {
    const { session } = await on(whole(value));
    expect((await answered(await run(session, "RETURN 1"))).results).toMatchObject([{ ...result, rowCount: 1 }]);
  });

  test("NONE is no row and no column, and is said", async () => {
    const { session } = await on(whole(NONE));
    expect(await answered(await run(session, "RETURN NONE"))).toMatchObject({
      results: [{ columns: [], rows: [] }],
      warnings: ["The statement answered NONE."],
    });
  });
});

describe("a text that may write", () => {
  test("is read to its end although its page is full, and is answered only then", async () => {
    const { server, session } = await on([begin(1), ...listOf(50, 10), 50, end(1)]);
    const started = performance.now();
    const answer = await run(session, "UPDATE a SET n = 1", { page: { offset: 0, limit: 5 } });
    expect(performance.now() - started).toBeGreaterThan(45);
    expect(await answered(answer)).toMatchObject({
      results: [{ rows: [0, 1, 2, 3, 4].map((n) => ({ n })) }],
      pageApplied: true,
    });
    expect(server.cancelled()).toBe(0);
  });

  test("whose rows an error takes back answers the error and no row", async () => {
    const { session } = await on([begin(1), rows(0, [int(1)], { last: false }), failed(0, "undone"), end(1)]);
    expect(refusalOf(await rejection(run(session, "CREATE a"))).message).toBe("undone.");
  });

  test("without an end may have been carried out, and says so", async () => {
    for (const steps of [
      [begin(1), one(0, int(1)), new Status(14, "Connection dropped")],
      [begin(1), new Status(13, "x")],
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one server after the other.
      const { session } = await on(steps);
      // oxlint-disable-next-line no-await-in-loop -- one server after the other.
      const refusal = refusalOf(await rejection(run(session, "CREATE a")));
      expect(refusal.message).toEndWith(
        "The statement may have been carried out. Look at the data before you run it again.",
      );
    }
  });

  test("that the server refused was not carried out, and is not said to be", async () => {
    for (const steps of [
      [new Status(3, "Parse error: no")],
      [begin(1), { frame: "error", error: { message: "Parse error: no" } }],
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one server after the other.
      const { session } = await on(steps);
      // oxlint-disable-next-line no-await-in-loop -- one server after the other.
      expect(refusalOf(await rejection(run(session, "CREATE a a"))).message).toBe("Parse error: no.");
    }
  });

  test("whose answer cannot be shown is still read to its end", async () => {
    const { server, session } = await on([
      begin(1),
      rows(0, [{ value: "duration", duration: { nanos: 4e9 } }], { last: false }),
      30,
      rows(0, [], { part: 1 }),
      end(1),
    ]);
    expect(refusalOf(await rejection(run(session, "CREATE a"))).message).toContain("may have been carried out");
    await Bun.sleep(20);
    expect(server.cancelled()).toBe(0);
  });

  test("larger than what is held says how many rows it shows", async () => {
    const megabyte = text("x".repeat(1_000_000));
    const parts = Array.from({ length: 20 }, (_, part) => rows(0, [megabyte], { part, last: part === 19 }));
    const { session } = await on([begin(1), ...parts, end(1)]);
    const answer = await answered(await run(session, "UPDATE a"));
    expect(answer.results[0]?.rows).toHaveLength(16);
    expect(answer.results[0]?.rowCount).toBeUndefined();
    expect(answer.warnings).toEqual([
      "Only the first 16 rows are shown: this statement was read to its end, and its answer takes more than 16 MiB.",
    ]);
  });
});

describe("several statements", () => {
  test("answer a result each, but for the ones that answered NONE", async () => {
    const { session } = await on(whole(NONE, [int(1), int(2)], record({ a: int(3) })));
    expect(await answered(await run(session, "LET $a = 1; SELECT * FROM a; RETURN {}"))).toMatchObject({
      results: [{ rows: [{ value: 1 }, { value: 2 }] }, { rows: [{ a: 3 }] }],
      warnings: [
        "This text answered 2 results. Where only the first is shown, run another statement by itself to see its result.",
      ],
      pageApplied: false,
    });
  });

  test("that all answered NONE answer one result of nothing", async () => {
    const { session } = await on(whole(NONE, NONE));
    expect(await answered(await run(session, "LET $a = 1; LET $b = 2"))).toMatchObject({
      results: [{ rows: [] }],
      warnings: ["The statement answered NONE."],
    });
  });

  test("hold a page's rows each, from the first on, and say which were cut", async () => {
    const { session } = await on([begin(2), ...listOf(5, 10), ...listOf(2, 10, 1), end(2)]);
    const answer = await answered(
      await run(session, "SELECT * FROM a; SELECT * FROM b", { page: { offset: 3, limit: 2 } }),
    );
    expect(answer.results.map(({ rows: each }) => each)).toEqual([
      [{ n: 0 }, { n: 1 }],
      [{ n: 0 }, { n: 1 }],
    ]);
    expect(answer.warnings).toEqual([
      "This text answered 2 results. Where only the first is shown, run another statement by itself to see its result.",
      "Only the first 2 rows of statement 1 are shown. Run it alone to read on.",
    ]);
  });

  test("of more than 200 results show the first 200", async () => {
    const { session } = await on(whole(...Array.from({ length: 201 }, () => int(1))));
    const answer = await answered(await run(session, "RETURN 1; ".repeat(201)));
    expect(answer.results).toHaveLength(200);
    expect(answer.warnings).toEqual([
      "This text answered 201 results. Where only the first is shown, run another statement by itself to see its result.",
      "Only the first 200 of 201 results are answered.",
    ]);
  });

  test("the first error that is no other's result is the run's, with its place among them", async () => {
    const follows = { details: { kind: "NotExecuted" } };
    const { session } = await on([begin(3), failed(0, "not run", follows), failed(1, "a fault"), one(2, NONE), end(3)]);
    expect(refusalOf(await rejection(run(session, "BEGIN; CREATE a; COMMIT"))).message).toBe(
      "Statement 2 of 3: a fault.",
    );
  });

  test("the first of several errors is the run's in whatever order they come", async () => {
    const { session } = await on([begin(3), failed(2, "c"), failed(0, "a"), failed(1, "b"), end(3)]);
    expect(refusalOf(await rejection(run(session, "CREATE a; CREATE b; CREATE c"))).message).toBe(
      "Statement 1 of 3: a.",
    );
  });

  test("an answer to more statements than the text has characters is none", async () => {
    const most = await on([begin(8), one(0, int(1)), end(1)]);
    expect((await answered(await run(most.session, "CREATE a"))).results).toHaveLength(1);
    const more = await on([begin(9), one(0, int(1)), end(1)]);
    expect(refusalOf(await rejection(run(more.session, "CREATE a"))).message).toBe(
      "The answer broke off before its end. The statement may have been carried out. Look at the data before you run it again.",
    );
  });

  test("one error of statements that stand alone leaves the others done", async () => {
    const { session } = await on([begin(2), one(0, NONE), failed(1, "a fault"), end(2)]);
    expect(refusalOf(await rejection(run(session, "CREATE a; CREATE b"))).message).toBe(
      "Statement 2 of 2: a fault. The other statements ran.",
    );
  });

  test("an error of the end of the server's own transaction is the run's", async () => {
    const { session } = await on([begin(3), one(0, NONE), one(1, int(1)), failed(2, "not committed"), end(3)], {
      readOnly: true,
    });
    expect(refusalOf(await rejection(run(session, "RETURN 1"))).message).toBe("not committed.");
  });
});

describe("the place of an error", () => {
  const fault = (line: number, column: number) => new Status(3, `Parse error: no\n --> [${line}:${column}]\n | x`);

  test("is where it stands in the typed text", async () => {
    const { session } = await on([fault(2, 8)]);
    expect(refusalOf(await rejection(run(session, "RETURN 1;\nRETURN x x")))).toMatchObject({
      kind: "query",
      position: 18,
    });
  });

  test("is the same behind a USE and inside the server's own transaction", async () => {
    const { session } = await on([fault(3, 8)], { readOnly: true });
    expect(refusalOf(await rejection(run(session, "USE NS a;\nRETURN 1 1"))).position).toBe(18);
  });

  test("is left out where the text has none there", async () => {
    const { session } = await on([fault(9, 9)]);
    expect(refusalOf(await rejection(run(session, "RETURN x x"))).position).toBeUndefined();
  });
});
