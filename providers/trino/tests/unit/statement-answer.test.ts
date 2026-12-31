/**
 * One statement's answer (`StatementAnswer` in src/http-transport.ts) over pages whose bodies a test cuts where it
 * wants: every kind of page is read the same wherever it is cut, as one read whole is, and the bounds and
 * the end of the statement on the cluster are the ones the file states. The requests themselves are
 * tests/unit/http-transport.test.ts's and tests/integration/rows-as-asked.test.ts's.
 */
import { createTextTransport, httpOrigin } from "@libredb/provider-sdk/net";
import { describe, expect, test } from "bun:test";
import { BATCH_MAX_BYTES, PAGE_MAX_BYTES } from "@libredb/provider-sdk/calls";
import { type AnswerCalls, StatementAnswer } from "../../src/http-transport";
import { TRINO_DIALECT, TrinoTransportError, type TrinoQueryOptions } from "../../src/transport";

const MIB = 1_048_576;
const STARTED = "started";
const CLEARED = "cleared";

/** A page's body: its parts in order, a function called for each part as it is asked for. */
type Parts = readonly (Buffer | (() => Buffer | Promise<Buffer>))[];

/** What a test does to the requests of the pages, each by its place. */
interface Requests {
  /** The headers the page is answered with. */
  readonly headers?: readonly Record<string, string>[];
  /** What the answer to the request waits for. */
  readonly after?: (at: number) => Promise<void> | undefined;
  /** What the answer to the cancel waits for. */
  readonly canceled?: Promise<void>;
}

interface Run {
  readonly rows: unknown[];
  readonly answer: StatementAnswer;
  readonly failure: { category: string; message: string; code: string | null } | undefined;
  /** The pages requested, each by its link, the bodies closed before their end and the statements ended. */
  readonly links: (string | undefined)[];
  readonly closed: number;
  readonly abandoned: string[];
}

function answerOver(
  pages: readonly Parts[],
  options: TrinoQueryOptions & { isWhole?: boolean } = {},
  { headers = [], after, canceled }: Requests = {},
) {
  const links: (string | undefined)[] = [];
  const abandoned: string[] = [];
  /** The first link each end of a statement was told to follow again. */
  const untaken: (string | undefined)[] = [];
  /** The row bytes the pages before each request had, as its budget says. */
  const accepted: (number | undefined)[] = [];
  const state = { closed: 0 };
  const calls: AnswerCalls = {
    dialect: TRINO_DIALECT,
    startedTransactionHeader: STARTED,
    clearTransactionHeader: CLEARED,
    place: undefined,
    checkLink: () => {},
    endAtOnce: () => {},
    abandon: async (queryId, link) => {
      abandoned.push(queryId);
      untaken.push(link);
      await canceled;
    },
    page: async (link, budget) => {
      const place = links.length;
      const parts = pages[place]!;
      links.push(link);
      accepted.push(budget?.accepted);
      await after?.(place);
      let at = 0;
      return {
        status: 200,
        contentType: "application/json",
        retryAfter: null,
        headers: headers[place] ?? {},
        read: async () => {
          const part = parts[at];
          at += 1;
          return part === undefined ? null : typeof part === "function" ? part() : part;
        },
        rest: () => Promise.reject(new Error("a page is read in parts")),
        close: () => {
          state.closed += 1;
        },
      };
    },
  };
  const answer = new StatementAnswer(calls, { isWhole: false, ...options });
  return { answer, links, abandoned, untaken, accepted, state };
}

/** Gives the caller's signal up while the page after the first is on its way, which then fails. */
async function abortAt(place: number, caller: AbortController): Promise<void> {
  if (place === 0) return;
  caller.abort();
  throw caller.signal.reason;
}

/** Fails the page after the first as the SDK's transport does where the request for it never left. */
async function neverSentAt(place: number): Promise<void> {
  if (place === 0) return;
  const transport = createTextTransport({
    origin: httpOrigin("http", "trino.test", 8080, (message) => new Error(message)),
    tls: null,
    maxSockets: 1,
    headers: {},
    lookup: () => null,
    failures: {
      refusal: (message) => new Error(message),
      failure: (_kind, message) => new Error(message),
      unreachable: (endpoint) => new Error(endpoint),
    },
  });
  await transport.request({
    method: "GET",
    url: "http://trino.test:8080/2",
    signal: AbortSignal.abort(),
    maxResponseBytes: 1,
  });
}

/** Every row of the answer to `pages`, or the failure it was read to. */
async function readAll(
  pages: readonly Parts[],
  options: TrinoQueryOptions & { isWhole?: boolean } = {},
  requests: Requests = {},
): Promise<Run> {
  const { answer, links, abandoned, state } = answerOver(pages, options, requests);
  const rows: unknown[] = [];
  let failure: Run["failure"];
  try {
    // oxlint-disable-next-line no-await-in-loop -- each read answers the rows after the one before.
    while (!answer.ended) rows.push(...(await answer.read()));
  } catch (error) {
    if (!(error instanceof TrinoTransportError)) throw error;
    failure = { category: error.category, message: error.message, code: error.code };
  }
  return { rows, answer, failure, links, closed: state.closed, abandoned };
}

/** What a run answered, without the runner's own objects. */
function said({ rows, answer, failure, links, abandoned }: Run) {
  const { ended, rowCount, queryId, fieldNames, columnTypes, operation, affectedRows, warnings, stats } = answer;
  return {
    rows,
    failure,
    links,
    abandoned,
    ...{ ended, rowCount, queryId, fieldNames, columnTypes, operation, affectedRows, warnings, stats },
  };
}

const COLUMNS = '"columns":[{"name":"a","type":"bigint"},{"name":"b","type":"varchar"}]';
const STATS = '"stats":{"state":"FINISHED","elapsedTimeMillis":7,"nested":{"data":[1,[2]]}}';
const WARNINGS =
  '"warnings":[{"warningCode":{"code":2,"name":"REDUNDANT_ORDER_BY"},"message":"ORDER BY \\"in\\" a [subquery]"}]';
const ERROR =
  '"error":{"message":"Division by zero: {[\\"]}","errorName":"DIVISION_BY_ZERO","errorType":"USER_ERROR","failureInfo":{"stack":["a","b"]}}';
const FIRST = '{"id":"q1","nextUri":"http://trino.test/1","stats":{"state":"QUEUED"}}';

/** Each kind of page, and the rows it holds as today's reader, which parsed a page whole, answered them. */
const PAGES: readonly (readonly [string, string, unknown[], string | undefined])[] = [
  [
    "rows, and what comes after them",
    `{"id":"q1","infoUri":"http://trino.test/ui",${COLUMNS},"data":[[1,"one"],[2,null]],${STATS},${WARNINGS},"updateType":"INSERT","updateCount":3}`,
    [
      [1, "one"],
      [2, null],
    ],
    undefined,
  ],
  [
    "a failure after rows",
    `{"id":"q1",${COLUMNS},"data":[[1,"one"]],${STATS},${ERROR},"warnings":[]}`,
    [[1, "one"]],
    'Division by zero: {["]}',
  ],
  [
    "rows with quotes, brackets, commas and escapes",
    `{"id":"q1",${COLUMNS},"data":[[1,"\\"],[\\"data\\":["],[2,"\\\\"],[3,"}]{,\\u0131\\n"]],${STATS}}`,
    [
      [1, '"],["data":['],
      [2, "\\"],
      [3, "}]{,\u0131\n"],
    ],
    undefined,
  ],
  [
    "characters of two, three and four bytes",
    `{"id":"q1",${COLUMNS},"data":[[1,"ışık"],[2,"漢字"],[3,"🧭é"]],${STATS}}`,
    [
      [1, "ışık"],
      [2, "漢字"],
      [3, "🧭é"],
    ],
    undefined,
  ],
  [
    "integers too wide for a double, inside a nested value too",
    `{"id":"q1",${COLUMNS},"data":[[9223372036854775807,"x"],[-9223372036854775808,[9007199254740993,1.5,{"k":12345678901234567890}]]],${STATS}}`,
    [
      ["9223372036854775807", "x"],
      ["-9223372036854775808", ["9007199254740993", 1.5, { k: "12345678901234567890" }]],
    ],
    undefined,
  ],
  ["no data at all", `{"id":"q1",${COLUMNS},${STATS}}`, [], undefined],
  ["data that is null", `{"id":"q1",${COLUMNS},"data":null,${STATS}}`, [], undefined],
  ["an empty list", `{"id":"q1",${COLUMNS},"data":[],${STATS}}`, [], undefined],
  [
    "space everywhere",
    `{ "id" : "q1" , ${COLUMNS} , "data" : [ [ 1 , "one" ] ,\n [ 2 , "two" ] ] , ${STATS} }\n`,
    [
      [1, "one"],
      [2, "two"],
    ],
    undefined,
  ],
  ["the columns after the rows", `{"id":"q1","data":[[1,"one"]],${COLUMNS},${STATS}}`, [[1, "one"]], undefined],
  [
    "spooled segments",
    `{"id":"q1",${COLUMNS},"data":{"encoding":"json+zstd","segments":[[1]]},${STATS}}`,
    [],
    "Trino answered with spooled result segments, which this client does not request and cannot read",
  ],
  [
    "rows without columns",
    `{"id":"q1","data":[[1,"one"]],${STATS}}`,
    [],
    "Trino sent rows it never declared columns for, so they cannot be read",
  ],
  [
    "a row of another width",
    `{"id":"q1",${COLUMNS},"data":[[1]],${STATS}}`,
    [],
    "Trino answered a row with 1 values for 2 columns, so the result cannot be read",
  ],
  [
    "a text that ends before its document",
    `{"id":"q1",${COLUMNS},"stats":{"state":"RUN`,
    [],
    `Trino answered something that is not a client protocol document: {"id":"q1",${COLUMNS},"stats":{"state":"RUN`,
  ],
  [
    "a text that is no document",
    "<html>a proxy's ışık page</html>",
    [],
    "Trino answered something that is not a client protocol document: <html>a proxy's ışık page</html>",
  ],
  ["a row that is no JSON", `{"id":"q1",${COLUMNS},"data":[[1,oops]],${STATS}}`, [], undefined],
];

describe("a page is read the same wherever it is cut", () => {
  test.each(PAGES)("%s", async (what, text, rows, failure) => {
    const bytes = Buffer.from(text);
    const whole = said(await readAll([[Buffer.from(FIRST)], [bytes]]));
    expect(whole.rows).toEqual(rows);
    if (what === "a row that is no JSON")
      expect(whole.failure?.message).toStartWith("Trino answered something that is");
    else expect(whole.failure?.message).toBe(failure);
    expect(whole.abandoned).toEqual(whole.failure === undefined ? [] : ["q1"]);

    for (let at = 1; at < bytes.length; at += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one cut at a time.
      const cut = said(await readAll([[Buffer.from(FIRST)], [bytes.subarray(0, at), bytes.subarray(at)]]));
      // What a page is quoted with is the part of it that had come.
      if (what === "a row that is no JSON") expect(cut.failure?.category).toBe("unreachable");
      else expect({ at, ...cut }).toEqual({ at, ...whole });
    }
    const single = Array.from(bytes, (_, at) => bytes.subarray(at, at + 1));
    const byBytes = said(await readAll([[Buffer.from(FIRST)], single]));
    if (what !== "a row that is no JSON") expect(byBytes).toEqual(whole);
  });

  test("the rows' bytes are the ones the wire had for them", async () => {
    const text = `{"id":"q1",${COLUMNS},"data":[[1,"one"],[2,"two"]],${STATS}}`;
    const { answer } = await readAll([[Buffer.from(text)]]);

    expect(answer.rowBytes).toBe('[1,"one"],[2,"two"]'.length);
  });
});

describe("the pages of an answer", () => {
  test("the page after one is asked for only once more rows are", async () => {
    const page = `{"id":"q1","nextUri":"http://trino.test/2",${COLUMNS},"data":[[1,"one"]]}`;
    const { answer, links } = answerOver([[Buffer.from(page)], [Buffer.from(`{"id":"q1",${COLUMNS}}`)]]);

    expect(await answer.read()).toEqual([[1, "one"]]);
    expect(await answer.read()).toEqual([]);
    expect(links).toEqual([undefined]);

    await answer.read();
    expect(links).toEqual([undefined, "http://trino.test/2"]);
  });

  test("an answer that is stopped lets go of its page and ends its statement, once", async () => {
    const page = `{"id":"q1",${COLUMNS},"data":[[1,"one"],`;
    const { answer, abandoned, state } = answerOver([[Buffer.from(page), Buffer.from('[2,"two"]]}')]]);
    await answer.read();

    await answer.stop();
    await answer.stop();

    expect(abandoned).toEqual(["q1"]);
    expect(state.closed).toBe(1);
    expect(answer.ended).toBe(false);
  });

  test("no read answers an empty list for ever: after a failure it fails with that again, and after a stop with the stop", async () => {
    const page = `{"id":"q1",${COLUMNS},"data":[[1,"one"],`;
    const failing = answerOver([[Buffer.from(page), Buffer.from(`[2,"two"]],${ERROR}}`)]]);
    const stopped = answerOver([[Buffer.from(page)]]);
    const failureOf = (answer: StatementAnswer): Promise<string> =>
      answer.read().then(
        (rows) => `answered ${rows.length} rows`,
        (error: Error) => error.message,
      );
    for (const _ of ["first", "second"]) {
      // oxlint-disable-next-line no-await-in-loop -- one part after the other.
      await failing.answer.read();
    }
    await stopped.answer.read();
    await stopped.answer.stop();

    expect(await failureOf(failing.answer)).toBe('Division by zero: {["]}');
    expect(await failureOf(failing.answer)).toBe('Division by zero: {["]}');
    expect(await failureOf(stopped.answer)).toBe("The request to Trino was cancelled");
    expect([failing.abandoned, stopped.abandoned]).toEqual([["q1"], ["q1"]]);
  });

  test("a stop while a read waits ends the statement once, and the read is told of it, whatever its page met", async () => {
    const page = `{"id":"q1","nextUri":"http://trino.test/2",${COLUMNS},"data":[[1,"one"]`;
    const gone = () => {
      throw new TrinoTransportError("unreachable", "Trino does not know the statement any more");
    };
    const inBody = answerOver([[Buffer.from(page), gone]]);
    const inNext = answerOver([[Buffer.from(`${page}]}`)], []], {}, { after: (at) => (at === 1 ? gone() : undefined) });
    await inBody.answer.read();
    await inNext.answer.read();
    await inNext.answer.read();

    for (const { answer, abandoned } of [inBody, inNext]) {
      const reading = answer.read().catch((error: Error) => error.message);
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      await answer.stop();

      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await reading).toBe("The request to Trino was cancelled");
      expect(abandoned).toEqual(["q1"]);
    }
  });

  test("a page that comes after the answer was let go of is closed, and nothing of it is read", async () => {
    const page = `{"id":"q1","nextUri":"http://trino.test/2",${COLUMNS},"data":[[1,"one"]]}`;
    const came = Promise.withResolvers<void>();
    let asked = 0;
    const late = () => {
      asked += 1;
      return Buffer.from(`{"id":"q1",${COLUMNS}}`);
    };
    const { answer, abandoned, state } = answerOver(
      [[Buffer.from(page)], [late]],
      {},
      {
        after: (at) => (at === 1 ? came.promise : undefined),
      },
    );
    await answer.read();
    await answer.read();

    const reading = answer.read().catch((error: Error) => error.message);
    await answer.stop();
    expect(abandoned).toEqual(["q1"]);
    came.resolve();

    expect(await reading).toBe("The request to Trino was cancelled");
    expect({ asked, ...state, abandoned }).toEqual({ asked: 0, closed: 1, abandoned: ["q1"] });
  });

  test("a stop before the statement's id came waits for it, ends the statement and reads no further", async () => {
    const came = Promise.withResolvers<void>();
    const next = '"nextUri":"http://trino.test/2","stats":{}}';
    const { answer, abandoned, links, state } = answerOver(
      [[Buffer.from('{"id":"q'), Buffer.from(`1",${next}`)]],
      {},
      {
        after: () => came.promise,
      },
    );

    const reading = answer.read().catch((error: Error) => error.message);
    const stopping = answer.stop();
    expect(abandoned).toEqual([]);
    came.resolve();
    await stopping;

    expect(abandoned).toEqual(["q1"]);
    expect(await reading).toBe("The request to Trino was cancelled");
    expect(links).toEqual([undefined]);
    expect(state.closed).toBe(0);
  });

  test("a second stop waits for the end the first one asked for", async () => {
    const page = `{"id":"q1",${COLUMNS},"data":[[1,"one"],`;
    const canceled = Promise.withResolvers<void>();
    const { answer, abandoned } = answerOver([[Buffer.from(page)]], {}, { canceled: canceled.promise });
    await answer.read();
    const order: string[] = [];

    const first = answer.stop();
    const second = answer.stop().then(() => order.push("stopped"));
    // Whatever does not wait for the cancel has settled by the time another answer was read through.
    await readAll([[Buffer.from(FIRST)], [Buffer.from(`{"id":"q1",${COLUMNS},"data":[[1,"one"]]}`)]]);
    order.push("canceled");
    canceled.resolve();
    await Promise.all([first, second]);

    expect(order).toEqual(["canceled", "stopped"]);
    expect(abandoned).toEqual(["q1"]);
  });

  test("a cancel of a statement whose first page is its last asks nothing of the cluster, and takes no row away", async () => {
    const came = Promise.withResolvers<void>();
    const page = `{"id":"q1",${COLUMNS},"data":[[1,"one"]]}`;
    const { answer, abandoned } = answerOver([[Buffer.from(page)]], {}, { after: () => came.promise });
    const reading = (async () => {
      const rows: unknown[] = [];
      // oxlint-disable-next-line no-await-in-loop -- each read answers the rows after the one before.
      while (!answer.ended) rows.push(...(await answer.read()));
      return rows;
    })();
    const started = performance.now();
    const cancelled = answer.cancel();
    came.resolve();

    expect(await cancelled).toBe(true);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(await reading).toHaveLength(1);
    expect(abandoned).toEqual([]);
  });

  test("a stop and a refused cancel at the same moment both say that the statement is not known to be over", async () => {
    const page = `{"id":"q1",${COLUMNS},"data":[[1,"one"]],"nextUri":"/2"}`;
    const refused = Promise.withResolvers<void>();
    const { answer, abandoned } = answerOver([[Buffer.from(page)]], {}, { canceled: refused.promise });
    await answer.read();
    refused.reject(new Error("no"));
    expect(await Promise.all([answer.cancel(), answer.stop()])).toEqual([false, false]);
    expect(abandoned).toEqual(["q1"]);
  });

  test("a first link is followed again only where it was asked for", async () => {
    const page = Buffer.from('{"id":"q1","nextUri":"/2"}');
    const given = new AbortController();
    const asked = answerOver([[page]], { signal: given.signal }, { after: (place) => abortAt(place, given) });
    const unasked = answerOver([[page]]);
    const unsent = answerOver([[page]], {}, { after: (place) => neverSentAt(place) });
    for (const { answer } of [asked, unasked, unsent]) {
      // The page's one part, then its end.
      // oxlint-disable-next-line no-await-in-loop -- each read follows the one before.
      await answer.read();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await answer.read();
    }
    await expect(asked.answer.read()).rejects.toThrow();
    await expect(unsent.answer.read()).rejects.toThrow();
    await unasked.answer.stop();

    expect([asked.links, asked.untaken]).toEqual([[undefined, "/2"], ["/2"]]);
    expect(unsent.untaken).toEqual([undefined]);
    expect([unasked.links, unasked.untaken]).toEqual([[undefined], [undefined]]);
  });

  test("a stop before anything was sent ends nothing, and nothing is sent after it", async () => {
    const { answer, abandoned, links } = answerOver([[Buffer.from(FIRST)]]);

    await answer.stop();

    expect(await answer.read().catch((error: Error) => error.message)).toBe("The request to Trino was cancelled");
    expect([abandoned, links]).toEqual([[], []]);
  });

  test("the transaction it started is the first page's that said one, and one it ended stays ended", async () => {
    const page = (next: number) => [Buffer.from(`{"id":"q1","nextUri":"http://trino.test/${next}"}`)];
    const { answer } = await readAll(
      [page(1), page(2), [Buffer.from('{"id":"q1"}')]],
      {},
      {
        headers: [{ [STARTED]: "first", [CLEARED]: "true" }, { [STARTED]: "second" }, {}],
      },
    );

    expect([answer.startedTransactionId, answer.endedTransaction]).toEqual(["first", true]);
  });

  test("the columns are the ones the first page declared that declared any", async () => {
    const other = '"columns":[{"name":"x","type":"date"},{"name":"y","type":"date"}]';
    const { answer } = await readAll([
      [Buffer.from(FIRST)],
      [Buffer.from(`{"id":"q1","nextUri":"http://trino.test/2",${COLUMNS}}`)],
      [Buffer.from(`{"id":"q1",${other},"data":[[1,"one"]]}`)],
    ]);

    expect([answer.fieldNames, answer.columnTypes]).toEqual([["a", "b"], { a: "bigint", b: "varchar" }]);
  });

  test("one that was read to its end has nothing to stop", async () => {
    const { answer, abandoned } = await readAll([[Buffer.from(`{"id":"q1",${COLUMNS}}`)]]);

    await answer.stop();

    expect(abandoned).toEqual([]);
  });
});

describe("the bounds of an answer", () => {
  const filler = Buffer.alloc(MIB, 0x20);
  const repeated = (part: Buffer, times: number): Buffer[] => Array.from({ length: times }, () => part);

  test("a page without rows is refused past 8 MiB, before its rows and after them", async () => {
    const refusal =
      "Trino sent more than 8 MiB beside the rows in one response, so it was not read. Select fewer columns.";

    const before = await readAll([[Buffer.from('{"id":"q1",'), ...repeated(filler, 9)]]);
    const after = await readAll([
      [Buffer.from(`{"id":"q1",${COLUMNS},"data":[]`), ...repeated(filler, 9), Buffer.from("}")],
    ]);

    expect(before.failure?.message).toBe(refusal);
    expect(after.failure?.message).toBe(refusal);
  });

  test("a declaration of 7 MiB is read", async () => {
    const { failure } = await readAll([
      [Buffer.from('{"id":"q1",'), ...repeated(filler, 7), Buffer.from(`${COLUMNS}}`)],
    ]);

    expect(failure).toBeUndefined();
  });

  test("rows that no page declares are not held past the first part of an answer", async () => {
    const row = Buffer.from("[1],".repeat(20_000));
    let asked = 0;
    const { failure } = await readAll([
      [
        Buffer.from('{"id":"q1","data":['),
        ...repeated(row, 100).map((part) => () => {
          asked += 1;
          return part;
        }),
      ],
    ]);

    expect(failure?.message).toBe("Trino sent rows it never declared columns for, so they cannot be read");
    expect(asked).toBe(4);
  });

  test("one row is refused past 32 MiB, and one of 31 MiB is read", async () => {
    const start = Buffer.from(`{"id":"q1",${COLUMNS},"data":[[1,"`);
    const end = Buffer.from('"]]}');

    const read = await readAll([[start, ...repeated(filler, 31), end]]);
    const refused = await readAll([[start, ...repeated(filler, 33), end]]);

    expect(String((read.rows[0] as unknown[])[1])).toHaveLength(31 * MIB);
    expect(refused.failure?.message).toStartWith("One row of the result is larger than 32 MiB and cannot be read here");
    expect(refused.abandoned).toEqual(["q1"]);
  });

  test("the row's own bytes count, up to the last one before its end", async () => {
    const row = '[1,"';
    const page = Buffer.from(`{"id":"q1",${COLUMNS},"data":[${row}`);
    const last = (more: number) => Buffer.alloc(MIB - row.length + more, 0x20);
    const upTo = (more: number) => readAll([[page, ...repeated(filler, 31), last(more), Buffer.from('"]]}')]]);

    const held = await upTo(0);

    expect(String((held.rows[0] as unknown[])[1])).toHaveLength(PAGE_MAX_BYTES - row.length);
    expect((await upTo(1)).failure?.message).toStartWith("One row of the result is larger than 32 MiB");
  });

  test("an answer read whole counts the row that has not ended", async () => {
    let asked = 0;
    const part = () => {
      asked += 1;
      return filler;
    };
    const { failure } = await readAll(
      [[Buffer.from(`{"id":"q1",${COLUMNS},"data":[[1,"`), ...Array.from({ length: 40 }, () => part)]],
      { isWhole: true },
    );

    expect(failure?.message).toContain("more than 32 MiB of rows");
    expect(asked).toBe(32);
  });
});

describe("a caller's cap on the bytes of rows", () => {
  const first = `{"id":"q1","nextUri":"http://trino.test/2",${COLUMNS},"data":[[1,"one"],[2,"two"],`;
  const pages: Parts[] = [
    [Buffer.from(first), Buffer.from('[3,"three"]]}')],
    [Buffer.from(`{"id":"q1",${COLUMNS},"data":[[4,"four"]]}`)],
  ];
  const ofFirst = '[[1,"one"],[2,"two"],[3,"three"]]'.length;
  const ofBoth = ofFirst + '[[4,"four"]]'.length;

  test("counts what the rows of all pages take as JSON, in however many parts they came", async () => {
    const within = await readAll(pages, { isWhole: true, maxRowBytes: ofBoth });
    const over = await readAll(pages, { isWhole: true, maxRowBytes: ofBoth - 1 }).catch((error: unknown) => error);

    expect(within.rows).toHaveLength(4);
    expect(over).toMatchObject({ limit: "bytes", seen: ofBoth, cap: ofBoth - 1 });
  });

  test("leaves the next page what the ones before it did not take", async () => {
    const { answer, accepted } = answerOver(pages, { isWhole: true, maxRowBytes: ofBoth });

    // oxlint-disable-next-line no-await-in-loop -- each read answers the rows after the one before.
    while (!answer.ended) await answer.read();

    expect(accepted).toEqual([0, ofFirst]);
  });
});

describe("a row that is large by itself", () => {
  const head = `{"id":"q1",${COLUMNS},"data":[`;
  /** A row of `parts` parts after the one that begins it, each a quarter of the size from which it is a large one. */
  const large = (n: number, parts: number, before = ""): Buffer[] => [
    Buffer.from(`${before}[${n},"`),
    ...Array.from({ length: parts }, () => Buffer.alloc(BATCH_MAX_BYTES / 4, 0x78)),
  ];

  /** What each read answered: the rows' numbers, with the size said of the row after them. */
  async function reads(pages: readonly Parts[], options: TrinoQueryOptions & { isWhole?: boolean } = {}) {
    const { answer } = answerOver(pages, options);
    const said: string[] = [];
    while (!answer.ended) {
      // oxlint-disable-next-line no-await-in-loop -- each read answers the rows after the one before.
      const rows = await answer.read();
      const next = answer.nextRowBytes === undefined ? "" : `next ${answer.nextRowBytes}`;
      if (rows.length > 0 || next !== "") said.push(`${rows.map(([n]) => n).join()} ${next}`.trim());
    }
    return said;
  }

  test("is said once, when 1 MiB of it came, and read by the reads after that", async () => {
    let asked = 0;
    const counted = large(2, 8).map((part) => () => {
      asked += 1;
      return part;
    });
    const { answer } = answerOver([[Buffer.from(`${head}[1,"one"],`), ...counted, Buffer.from('"],[3,"three"]]}')]]);

    expect(await answer.read()).toEqual([[1, "one"]]);
    // oxlint-disable-next-line no-await-in-loop -- one part after the other.
    while (answer.nextRowBytes === undefined) expect(await answer.read()).toEqual([]);

    expect(answer.nextRowBytes).toBe(PAGE_MAX_BYTES);
    expect(asked).toBe(5);
    let rows: readonly (readonly unknown[])[] = [];
    while (rows.length === 0) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      rows = await answer.read();
      expect(answer.nextRowBytes).toBeUndefined();
    }
    expect(rows.map(([n]) => n)).toEqual([2, 3]);
  });

  test("is said again for the next such row, on the same page and on the next", async () => {
    const next = ',"nextUri":"http://trino.test/2"}';
    const said = await reads([
      [Buffer.from(head), ...large(1, 5), ...large(2, 5, '"],'), Buffer.from(`"]]${next}`)],
      [Buffer.from(head), ...large(3, 5), Buffer.from('"]]}')],
    ]);

    const size = `next ${PAGE_MAX_BYTES}`;
    expect(said).toEqual([size, "1", size, "2", size, "3"]);
  });

  test("that begins in the part in which the one before it ended is said with that one", async () => {
    const both = Buffer.concat([Buffer.from('"],'), ...large(2, 5)]);
    const said = await reads([[Buffer.from(head), ...large(1, 5), both, Buffer.from('"]]}')]]);

    expect(said).toEqual([`next ${PAGE_MAX_BYTES}`, `1 next ${PAGE_MAX_BYTES}`, "2"]);
  });

  test("is not said of an answer read whole, nor before the columns are known", async () => {
    const page = [Buffer.from(head), ...large(1, 8), Buffer.from('"]]}')];
    const { answer } = answerOver([[Buffer.from('{"id":"q1","data":['), ...large(1, 8)]]);

    expect(await reads([page], { isWhole: true })).toEqual(["1"]);
    for (const _ of large(1, 8)) {
      // oxlint-disable-next-line no-await-in-loop -- one part after the other.
      await answer.read();
      expect(answer.nextRowBytes).toBeUndefined();
    }
  });
});
