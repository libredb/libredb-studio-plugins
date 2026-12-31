/**
 * A result page by page. A batch is as large as Salesforce makes it, and each request is one of the org's calls: every
 * test counts them. The forms are those of the REST guide's pages on a query and its options.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { failureOf } from "../helpers/client";
import type { SalesforceOptions } from "../helpers/fake-salesforce";
import { type Connected, connect, readAll, records, WHOLE } from "../helpers/run";

let connected: Connected | undefined;
afterEach(async () => {
  expect(connected?.server.unknown ?? []).toEqual([]);
  await connected?.close();
  connected = undefined;
});

const S = "SELECT Id, Name FROM Account";
const PLACE = "/services/data/v67.0/query/01gRO0000016PIAYA2";
const page = (limit: number, offset = 0) => ({ limit, offset });
const start = async (count: number, options: SalesforceOptions = {}, batch?: number) =>
  (connected = await connect({
    queries: { [S]: { records: records(count), ...(batch === undefined ? {} : { batch }) } },
    ...options,
  }));

const asked = ({ server }: Connected) =>
  server.requests
    .filter(({ operation }) => operation !== "token")
    .map(({ headers }) => headers["sforce-query-options"]);

describe("the number of records that is asked for", () => {
  test.each([
    [page(50), "batchSize=200"],
    [page(500), "batchSize=500"],
    [page(5_000), "batchSize=2000"],
    [WHOLE, "batchSize=2000"],
  ])("%j", async (bound, header) => {
    const { read } = await start(10);
    expect((await read(S, bound)).rows).toHaveLength(10);
    expect(asked(connected as Connected)).toEqual([header]);
  });
});

test("the pages of a result are its rows in their order, and only a page beyond what is held costs a call", async () => {
  const { read, server } = await start(520);
  const seen: unknown[] = [];
  const calls: number[] = [];
  for (let offset = 0; offset < 520; offset += 50) {
    // oxlint-disable-next-line no-await-in-loop -- each page follows the one before it.
    const { rows, rowCount, warnings } = await read(S, page(50, offset));
    expect({ rowCount, warnings }).toEqual({ rowCount: undefined, warnings: [] });
    seen.push(...rows.map(({ Name }) => Name));
    calls.push(server.calls());
  }
  expect(seen).toEqual(records(520).map(({ Name }) => Name));
  expect(calls).toEqual([1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3]);
});

test.each([7, 199, 333, 2_000])(
  "a batch of %i records where 200 were asked for is counted as it came",
  async (batch) => {
    const { read } = await start(700, {}, batch);
    const names: unknown[] = [];
    for (const offset of [0, 100, 200, 300, 400, 500, 600]) {
      // oxlint-disable-next-line no-await-in-loop -- each page follows the one before it.
      names.push(...(await read(S, page(100, offset))).rows.map(({ Name }) => Name));
    }
    expect(names).toEqual(records(700).map(({ Name }) => Name));
  },
);

test("a whole result says how many rows it has and what it took", async () => {
  const { read, server } = await start(5_000);
  const { rows, rowCount, warnings } = await read(S);
  expect(rows.map(({ Name }) => Name)).toEqual(records(5_000).map(({ Name }) => Name));
  expect({ rowCount, warnings, calls: server.calls() }).toEqual({
    rowCount: 5_000,
    warnings: ["This result took 3 API calls."],
    calls: 3,
  });
  expect(server.asked()).toEqual(["token", "query", "more", "more"]);
});

test("nothing is asked for before a row is pulled, and a result that is let go asks for no more", async () => {
  const { source, server } = await start(6_000);
  const result = await source(S);
  expect(server.calls()).toBe(1);
  const { rows } = await readAll(result, { most: 1_900 });
  expect({ rows: rows.length, calls: server.calls() }).toEqual({ rows: 1_900, calls: 1 });
});

test("a result closed before all its rows were taken says no number of rows, and goes on from there", async () => {
  const { source, read, server } = await start(100);
  expect((await readAll(await source(S), { most: 10 })).rowCount).toBeUndefined();
  expect((await read(S, page(50, 10))).rows[0]?.Name).toBe("name 10");
  expect(server.count("query")).toBe(1);
});

test("a row with a child list that was cut short is told of with the first rows, or at the end of later ones", async () => {
  const child = { totalSize: 9, done: false, records: records(1), nextRecordsUrl: `${PLACE}-1` };
  // A text that only looks like a cut list is none.
  const rows = records(5).map((record, at) =>
    at === 1 || at === 4 ? { ...record, Contacts: child } : { ...record, Name: '"done":false' },
  );
  const sentence = "In 1 row not all child records are shown. Query the child object itself to read them.";
  connected = await connect({ queries: { [S]: { records: rows, batch: 3 } } });
  expect((await connected.read(S, page(1))).warnings).toEqual([]);
  expect(connected.said()).toEqual([]);
  expect((await connected.read(S, page(2))).warnings).toEqual([]);
  expect(connected.said()).toEqual([sentence]);
  expect((await connected.read(S)).warnings).toEqual([sentence, "This result took 2 API calls."]);
  // The last row was read with the one before it and never taken.
  expect((await readAll(await connected.source(S), { most: 4 })).warnings).toEqual(["This result took 2 API calls."]);
  expect(connected.said()).toEqual([sentence]);
});

test("a list that was cut short within another one is told of as well", async () => {
  const inner = { totalSize: 9, done: false, records: records(1), nextRecordsUrl: `${PLACE}-1` };
  const outer = { totalSize: 1, done: true, records: records(1).map((record) => ({ ...record, Tasks: inner })) };
  connected = await connect({
    queries: { [S]: { records: records(1).map((each) => ({ ...each, Contacts: outer })) } },
  });
  await connected.read(S);
  expect(connected.said()[0]).toStartWith("In 1 row not all child records are shown.");
});

test("a field that comes first in a later answer is a new column, and the rows before it lack it", async () => {
  const rows = records(2_010).map((record, at) => (at === 2_005 ? { ...record, Late__c: 7 } : record));
  connected = await connect({ queries: { [S]: { records: rows } } });
  const read = await connected.read(S);
  expect(read.columns).toEqual(["Id", "Name", "Late__c"]);
  expect(read.rows.flatMap(({ Late__c }, at) => (Late__c === undefined ? [] : [[at, Late__c]]))).toEqual([[2_005, 7]]);
});

describe("a run of 25 requests", () => {
  test("stops there and says so", async () => {
    const { read, server } = await start(60, {}, 2);
    const { rows, rowCount, warnings } = await read(S);
    expect({ rows: rows.length, rowCount, calls: server.calls() }).toEqual({
      rows: 50,
      rowCount: undefined,
      calls: 25,
    });
    expect(warnings).toEqual([
      "The run stopped after 25 API calls, before the end. Narrow the query, or load more.",
      "This result took 25 API calls.",
    ]);
  });

  test("is whole where the 25th answer is the last", async () => {
    const { read } = await start(50, {}, 2);
    const { rowCount, warnings } = await read(S);
    expect({ rowCount, warnings }).toEqual({ rowCount: 50, warnings: ["This result took 25 API calls."] });
  });

  test("ends earlier once the answers took 32 MiB", async () => {
    const big = records(12).map((record) => ({ ...record, Text__c: "x".repeat(5 * 1_048_576) }));
    connected = await connect({ queries: { [S]: { records: big, batch: 1 } } });
    const { rows, warnings } = await connected.read(S);
    expect(rows).toHaveLength(7);
    expect(warnings[0]).toBe("The run stopped after 7 API calls, before the end. Narrow the query, or load more.");
  });
});

describe("a way on that leads nowhere ends the result with an error", () => {
  const answering = (...answers: readonly object[]): SalesforceOptions => {
    let at = 0;
    return {
      interrupt: ({ operation }) =>
        operation === "query" || operation === "more"
          ? { body: { totalSize: 9_000, done: false, records: records(200, at * 200), ...answers[at++] } }
          : undefined,
    };
  };
  const last = { done: true };

  test.each<[string, readonly object[], string]>([
    ["none is named", [{}], "a part of this result and no way to go on"],
    ["null is named", [{ nextRecordsUrl: null }], "a part of this result and no way to go on"],
    ["the same place", [{ nextRecordsUrl: `${PLACE}-200` }, { nextRecordsUrl: `${PLACE}-200` }, last], "read already"],
    [
      "a place before it",
      [{ nextRecordsUrl: `${PLACE}-200` }, { nextRecordsUrl: `${PLACE}-100` }, last],
      "read already",
    ],
    [
      "another host",
      [{ nextRecordsUrl: `https://example.org${PLACE}-200` }, last],
      "in a form this package does not know",
    ],
    [
      "another path",
      [{ nextRecordsUrl: "/services/data/v67.0/sobjects/" }, last],
      "in a form this package does not know",
    ],
  ])("%s", async (_what, answers, said) => {
    const { read } = await start(0, answering(...answers));
    expect((await failureOf(read(S))).message).toContain(said);
  });

  test("answers without a record are followed three times in a row, and not a fourth", async () => {
    const empty = (at: number) => ({ records: [], nextRecordsUrl: `${PLACE}-${at}` });
    const { read } = await start(0, answering({ nextRecordsUrl: `${PLACE}-1` }, empty(2), empty(3), empty(4), last));
    expect((await read(S)).rows).toHaveLength(400);
    await connected?.close();
    const { read: again } = await start(0, answering(...[1, 2, 3, 4].map(empty), last));
    expect((await failureOf(again(S))).message).toContain("answered no rows several times");
  });
});

describe("a page that is asked for again or late", () => {
  test("is refused before anything is sent where its result is no longer held", async () => {
    const { read, server } = await start(900);
    for (const offset of [50, 200]) {
      // oxlint-disable-next-line no-await-in-loop -- one after another, so that the calls can be counted.
      const { kind, message } = await failureOf(read(S, page(50, offset)));
      expect(kind).toBe("offset-unsupported");
      expect(message).toEndWith("Run the statement again.");
    }
    expect(server.requests).toHaveLength(0);
  });

  test("of the fifth result back is refused, and of the fourth is not", async () => {
    const statements = Array.from({ length: 5 }, (_, at) => `SELECT Id FROM Made_${at}__c`);
    connected = await connect({
      queries: Object.fromEntries(statements.map((each) => [each, { records: records(100) }])),
    });
    // oxlint-disable-next-line no-await-in-loop -- in their order, since the oldest is the one that goes.
    for (const each of statements) await connected.read(each, page(50));
    expect((await failureOf(connected.read(statements[0] as string, page(50, 50)))).kind).toBe("offset-unsupported");
    expect((await connected.read(statements[1] as string, page(50, 50))).rows).toHaveLength(50);
  });

  test("starts anew where the first page is asked for again", async () => {
    const { read, server } = await start(300);
    await read(S, page(50));
    await read(S, page(50));
    expect(server.count("query")).toBe(2);
  });

  test("finds nothing of a result whose first page was run again and failed", async () => {
    let fails = false;
    const { read } = await start(300, {
      interrupt: () => (fails ? { status: 503, body: "" } : undefined),
    });
    await read(S, page(50));
    fails = true;
    await failureOf(read(S, page(50)));
    fails = false;
    expect((await failureOf(read(S, page(50, 50)))).kind).toBe("offset-unsupported");
  });

  test("of several answers is asked for again from its first row after a later one failed", async () => {
    let fails = true;
    const { read } = await start(
      1_000,
      {
        interrupt: ({ operation }, nth) =>
          operation === "more" && nth === 3 && fails ? { status: 503, body: "" } : undefined,
      },
      200,
    );
    await read(S, page(200));
    expect((await failureOf(read(S, page(700, 200)))).message).toContain("not available");
    fails = false;
    expect((await read(S, page(700, 200))).rows.map(({ Name }) => Name)).toEqual(
      records(700, 200).map(({ Name }) => Name),
    );
  });

  test("is asked for again after its request failed", async () => {
    let fails = true;
    const { read, server } = await start(400, {
      interrupt: ({ operation }) => (operation === "more" && fails ? { status: 503, body: "" } : undefined),
    });
    await read(S, page(200));
    expect((await failureOf(read(S, page(200, 200)))).message).toContain("not available");
    fails = false;
    expect((await read(S, page(200, 200))).rows.map(({ Name }) => Name)).toEqual(
      records(200, 200).map(({ Name }) => Name),
    );
    expect(server.asked()).toEqual(["token", "query", "more", "more"]);
  });

  test("whose place Salesforce let go of says what to do", async () => {
    const { read } = await start(400, {
      interrupt: ({ operation }) =>
        operation === "more"
          ? { status: 400, body: [{ message: "invalid query locator", errorCode: "INVALID_QUERY_LOCATOR" }] }
          : undefined,
    });
    await read(S, page(200));
    expect((await failureOf(read(S, page(200, 200)))).message).toBe(
      "Salesforce no longer holds the rest of this result. Run the statement again.",
    );
  });
});

test("a record too large for one batch says its size first and is then the row", async () => {
  const Text__c = "é".repeat(5 * 1_048_576);
  connected = await connect({
    queries: { [S]: { records: [...records(1), { attributes: {}, Id: "x", Text__c }, ...records(1, 1)] } },
  });
  const { rows } = await connected.read(S);
  expect(rows.map(({ Id }) => Id)).toEqual([records(1)[0]?.Id, "x", records(1, 1)[0]?.Id] as never);
  expect(rows[1]?.Text__c).toBe(Text__c);
});

describe("one read", () => {
  const ROOM = { maxRows: 1_000, maxBytes: 1_073_741_824, measure: () => 1, readsNextRowBytes: true } as const;
  const long = (each: Record<string, unknown>, length: number) => ({ ...each, Text__c: "x".repeat(length) });

  test("makes no more rows than 256 KiB of text are, or one", async () => {
    const rows = records(7).map((each, at) => long(each, at < 5 ? 100_000 : 300_000));
    connected = await connect({ queries: { [S]: { records: rows } } });
    const result = await connected.source(S);
    const sizes: number[] = [];
    for (let done = false; !done;) {
      const batch = await result.next(ROOM);
      sizes.push(batch.rows.length);
      ({ done } = batch);
    }
    await result.close();
    expect(sizes).toEqual([2, 2, 1, 1, 1]);
  });

  test("says the size of a row of 1 MiB before it makes it", async () => {
    const rows = [records(1)[0], long(records(1, 1)[0] as Record<string, unknown>, 1_048_576), records(1, 2)[0]];
    connected = await connect({ queries: { [S]: { records: rows } } });
    const result = await connected.source(S);
    const read = async () => {
      const { rows: made, nextRowBytes } = await result.next(ROOM);
      return [made.length, nextRowBytes !== undefined && nextRowBytes > 1_048_576];
    };
    const reads = [await read(), await read(), await read(), await read()];
    await result.close();
    expect(reads).toEqual([
      [1, false],
      [0, true],
      [1, false],
      [1, false],
    ]);
  });
});

test("two pages of one result at once have their rows, and the one that is let go of says why", async () => {
  const { read } = await start(1_000, { latencyMs: 5 });
  await read(S, page(200));
  const both = await Promise.all([read(S, page(200, 200)), read(S, page(200, 200))]);
  for (const { rows } of both) expect(rows[0]?.Name).toBe("name 200");
  await Promise.all([read(S, page(200, 400)), read(S, page(100, 400))]);
  await read(S, page(200, 600));
  expect((await failureOf(read(S, page(200, 400)))).message).toBe(
    "This page can no longer be continued, because the connection was opened again, or another page or other results took its place. Run the statement again.",
  );
});

test("from 80% of the org's calls each run says so, and below it none does", async () => {
  const { read, server, said } = await start(1, { used: 798, allowed: 1_000 });
  await read(S);
  expect(said()).toEqual([]);
  // With the first rows, and not once more at the end.
  expect((await read(S)).warnings).toEqual([]);
  expect(said()).toEqual([
    "The org has used 800 of its 1,000 API calls of the last 24 hours. Studio's reads count too.",
  ]);
  // The user's own query is never held back.
  server.others(5_000);
  expect((await read(S)).rows).toHaveLength(1);
});

test("a statement the gate refuses sends nothing, for a click, a page and a whole result", async () => {
  const { read, server } = await start(1);
  for (const bound of [WHOLE, page(50), page(50, 50)]) {
    // oxlint-disable-next-line no-await-in-loop -- one after another is enough.
    expect((await failureOf(read(`${S} FOR VIEW`, bound))).kind).toBe("refused-before-send");
  }
  expect(server.requests).toHaveLength(0);
});
