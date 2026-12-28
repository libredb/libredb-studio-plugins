/**
 * One statement's answer (`StatementAnswer` in src/http-transport.ts) over pages whose bodies a test cuts where it
 * wants: every kind of page is read the same wherever it is cut, as one read whole is, and the bounds and
 * the end of the statement on the cluster are the ones the file states. The requests themselves are
 * tests/unit/http-transport.test.ts's and tests/integration/rows-as-asked.test.ts's.
 */
import { describe, expect, test } from "bun:test";
import { type AnswerCalls, StatementAnswer } from "../../src/http-transport";
import { TRINO_DIALECT, TrinoTransportError, type TrinoQueryOptions } from "../../src/transport";

const MIB = 1_048_576;
const STARTED = "started";
const CLEARED = "cleared";

/** A page's body: its parts in order, a function called for each part as it is asked for. */
type Parts = readonly (Buffer | (() => Buffer))[];

interface Run {
  readonly rows: unknown[];
  readonly answer: StatementAnswer;
  readonly failure: { category: string; message: string; code: string | null } | undefined;
  /** The pages requested, each by its link, the bodies closed before their end and the statements ended. */
  readonly links: (string | undefined)[];
  readonly closed: number;
  readonly abandoned: string[];
}

function answerOver(pages: readonly Parts[], options: TrinoQueryOptions & { isWhole?: boolean } = {}) {
  const links: (string | undefined)[] = [];
  const abandoned: string[] = [];
  const state = { closed: 0 };
  const calls: AnswerCalls = {
    dialect: TRINO_DIALECT,
    startedTransactionHeader: STARTED,
    clearTransactionHeader: CLEARED,
    checkLink: () => {},
    abandon: async (queryId) => {
      abandoned.push(queryId);
    },
    page: async (link) => {
      const parts = pages[links.length]!;
      links.push(link);
      let at = 0;
      return {
        status: 200,
        contentType: "application/json",
        retryAfter: null,
        headers: {},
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
  return { answer: new StatementAnswer(calls, { isWhole: false, ...options }), links, abandoned, state };
}

/** Every row of the answer to `pages`, or the failure it was read to. */
async function readAll(pages: readonly Parts[], options: TrinoQueryOptions & { isWhole?: boolean } = {}): Promise<Run> {
  const { answer, links, abandoned, state } = answerOver(pages, options);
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
    expect(await failureOf(stopped.answer)).toBe("The rest of the result was not read, since its reader let go of it");
    expect([failing.abandoned, stopped.abandoned]).toEqual([["q1"], ["q1"]]);
  });

  test("a stop while a read waits ends the statement once, and the read is told of it", async () => {
    const page = `{"id":"q1",${COLUMNS},"data":[[1,"one"],`;
    const { answer, abandoned } = answerOver([
      [
        Buffer.from(page),
        () => {
          throw new TrinoTransportError("cancelled", "closed under it");
        },
      ],
    ]);
    await answer.read();

    const reading = answer.read().catch((error: Error) => error.message);
    await answer.stop();

    expect(await reading).toBe("closed under it");
    expect(abandoned).toEqual(["q1"]);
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
});
