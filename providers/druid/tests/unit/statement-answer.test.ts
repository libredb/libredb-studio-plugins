/**
 * One statement's answer (`StatementAnswer` in src/http-transport.ts) over a body whose parts a test cuts where it wants.
 *
 * Every kind of body is read the same wherever it is cut, and as `agentQuery` reads it, which parses its answer whole;
 * and the bounds and the end of the statement on the server are the ones the file states. What a session does with its
 * sockets is tests/integration/rows-as-asked.test.ts's.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { BATCH_MAX_BYTES, PAGE_MAX_BYTES } from "@libredb/provider-sdk/calls";
import { mapDruidError } from "../../src/errors";
import { type AnswerCalls, openHttpTransport, StatementAnswer } from "../../src/http-transport";
import { DruidDeadlineError, type DruidTransport, DruidTransportError } from "../../src/transport";
import { fetchHandlerServer, type HttpServer, LOOPBACK_LOOKUP } from "../helpers/http-server";

const MIB = 1_048_576;
const INCOMPLETE = "Druid ended the response before it was complete, so the result is incomplete";

/** What an answer was read to: its columns and rows, or how it failed. */
interface Outcome {
  readonly columns?: unknown;
  readonly rows?: unknown;
  readonly failure?: unknown;
}

const failureOf = (error: unknown): Outcome => {
  if (!(error instanceof DruidTransportError)) throw error;
  const { message, category, errorCode, persona, failure } = error;
  return {
    failure: { message, category, errorCode, persona, failure, kind: (mapDruidError(error) as { kind: string }).kind },
  };
};

/** A body's parts, in order: a function is called as its part is asked for. */
type Parts = readonly (Buffer | (() => Buffer))[];

function answerOver(parts: Parts, { status = 200, isWhole = false, context = null as string | null } = {}) {
  const seen = {
    abandoned: 0,
    /** Whether the statement was known to the server as its end was asked for. */
    isKnown: undefined as boolean | undefined,
    over: 0,
    closed: 0,
    stopped: false,
    order: [] as string[],
  };
  const calls: AnswerCalls = {
    send: async (signal) => {
      signal.addEventListener("abort", () => {
        seen.stopped = true;
        seen.order.push("stopped");
      });
      let at = 0;
      const read = async () => {
        const part = parts[at];
        at += 1;
        return part === undefined ? null : typeof part === "function" ? part() : part;
      };
      return {
        status,
        contentType: "application/json",
        retryAfter: null,
        headers: { "x-druid-response-context": context },
        read,
        rest: async () =>
          Buffer.concat(parts.map((part) => (typeof part === "function" ? part() : part))).toString("utf8"),
        close: () => {
          seen.closed += 1;
          seen.order.push("closed");
        },
      };
    },
    abandon: async (sentAt) => {
      seen.abandoned += 1;
      seen.isKnown = sentAt === null;
      seen.order.push("abandoned");
    },
    over: () => {
      seen.over += 1;
      seen.order.push("over");
    },
  };
  return { answer: new StatementAnswer(calls, isWhole), seen };
}

async function readToEnd(answer: StatementAnswer): Promise<Outcome> {
  const rows: unknown[] = [];
  try {
    while (!answer.ended) for (const row of await answer.read()) rows.push(row);
  } catch (error) {
    return failureOf(error);
  }
  return { columns: answer.columns, rows };
}

let server: HttpServer;
let transport: DruidTransport;
let whole = { text: "", status: 200 };

beforeAll(async () => {
  server = await fetchHandlerServer(() => new Response(whole.text, { status: whole.status }));
  transport = openHttpTransport(
    { host: "127.0.0.1", port: server.port, secure: false, identity: "127.0.0.1", tunnelled: false },
    LOOPBACK_LOOKUP,
  );
});

afterAll(async () => {
  await transport.close();
  await server.close();
});

/** `text` as an answer that is parsed whole reads it. */
async function readWhole(text: string): Promise<Outcome> {
  whole = { text, status: 200 };
  try {
    const { rows, fieldNames, sqlTypes, nativeTypes } = await transport.agentQuery("SELECT 1", {
      queryId: "whole",
      timeoutMs: 1000,
      signal: AbortSignal.timeout(10_000),
      maxResponseBytes: MIB,
    });
    return {
      columns: { fieldNames, sqlTypes, nativeTypes },
      rows: rows.map((row) => fieldNames!.map((name) => row[name])),
    };
  } catch (error) {
    return failureOf(error);
  }
}

const HEAD = '["n","body"],["LONG","STRING"],["BIGINT","VARCHAR"]';

const BODIES: readonly (readonly [string, string])[] = [
  ["rows", `[${HEAD},[1,"one"],[2,"two"],[3,null]]\n`],
  ["quotes, brackets and escapes", `[${HEAD},[1,"\\"],[\\\\"],[2,"[]{},:\\\\\\""],[3,"\\u0131\\n"]]\n`],
  ["characters of several bytes", `[${HEAD},[1,"\u0131\u015f\u0131k \u6f22\u5b57 \u{1f9ed}"],[2,"\u00e9"]]\n`],
  ["integers of 64 bits", `[${HEAD},[9007199254740993,"9007199254740993"],[-9223372036854775808,"x"],[42,"y"]]`],
  ["a duplicated column", '[["c","c","c (2)"],["LONG","LONG","LONG"],["INTEGER","INTEGER","INTEGER"],[1,2,3]]'],
  ["nested values", `[${HEAD},[1,{"a":[1,{"b":"]"}]}],[[2,[3]],"x"]]`],
  ["no rows", `[${HEAD}]\n`],
  ["no columns' types", '[["n"],null,"nope",[1]]'],
  ["spaces between the rows", ` [ ${HEAD} , [1,"one"] ,\n[2,"two"] ] \n`],
  ["an empty list", "[]"],
  ["two elements", '[["n"],["LONG"]]'],
  ["a first element that is no list", '[{"a":1},["LONG"],["BIGINT"],[1]]'],
  ["a row of another width", `[${HEAD},[1,"one"],[2],[3,"three"]]`],
  ["a row that is no list", `[${HEAD},[1,"one"],7]`],
  [
    "an error envelope with 200",
    '{"error":"druidException","errorCode":"general","persona":"USER","category":"CANCELED","errorMessage":"Query \\"x\\" cancelled"}',
  ],
  ["another object", '{"rows":[[1,2],[3]]}'],
  ["a value that is no list", '"unexpected"'],
  ["no JSON", "<html>[[1]]</html>"],
  ["a list that is no JSON", `[${HEAD},[1,one]]`],
  ["a bracket of the other kind", `[${HEAD},[1,"one"}]`],
  ["something after the list", `[${HEAD},[1,"one"]] x`],
  ["a comma before the end", `[${HEAD},[1,"one"],]`],
  ["nothing", ""],
];

describe("a body cut at any byte", () => {
  test.each(BODIES)("is read as the whole of it is: %s", async (_name, text) => {
    const expected = await readWhole(text);
    const bytes = Buffer.from(text);
    const read = (parts: Parts, isWhole = false) => readToEnd(answerOver(parts, { isWhole }).answer);

    for (let at = 0; at <= bytes.length; at += 1) {
      const parts = [bytes.subarray(0, at), bytes.subarray(at)].filter((part) => part.length > 0);
      // oxlint-disable-next-line no-await-in-loop -- one cut after the other, so the first that differs is told.
      expect(await read(parts)).toEqual(expected);
    }
    const each = Array.from(bytes, (_byte, at) => bytes.subarray(at, at + 1));
    expect(await read(each)).toEqual(expected);
    expect(await read(each, true)).toEqual(expected);
  });

  test.each(BODIES.slice(0, 5))("and ended there is the incomplete result it is: %s", async (_name, text) => {
    const bytes = Buffer.from(text.trimEnd());

    for (let at = 0; at < bytes.length; at += 1) {
      const { answer, seen } = answerOver([bytes.subarray(0, at)].filter((part) => part.length > 0));
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const { failure } = await readToEnd(answer);
      expect(failure).toMatchObject({ message: INCOMPLETE, category: "TRANSPORT_FAILURE", kind: "database" });
      // The server has said all it had to say.
      expect(seen.abandoned).toBe(0);
    }
  });
});

describe("the rows as they come", () => {
  test("are answered as soon as they ended, with the columns before the first", async () => {
    const { answer, seen } = answerOver(
      ['[["n"],["LONG"]', ',["BIGINT"]', ",[1],[2", "],[3]", "]"].map((part) => Buffer.from(part)),
      { context: '{"missingSegments":[{},{}]}' },
    );

    const reads: unknown[] = [];
    // oxlint-disable-next-line no-await-in-loop -- one part after the other.
    while (!answer.ended) reads.push([await answer.read(), answer.columns?.fieldNames, answer.rowCount]);

    expect(reads).toEqual([
      [[], undefined, 0],
      // An element ends with the comma after it.
      [[], undefined, 0],
      [[[1]], ["n"], 1],
      [[[2]], ["n"], 2],
      [[[3]], ["n"], 3],
      [[], ["n"], 3],
    ]);
    expect(answer.unavailableSegments).toBe(2);
    expect(await answer.read()).toEqual([]);
    await answer.stop();
    expect(seen).toMatchObject({ abandoned: 0, over: 1, closed: 0, stopped: false });
  });

  test("are parsed once, and nothing of the body is kept to be read again at its end", async () => {
    const body = `[${HEAD},${Array.from({ length: 1000 }, (_, n) => `[${n},"${"x".repeat(100)}"]`).join()}]`;
    const { answer } = answerOver([Buffer.from(body)]);
    const parse = spyOn(JSON, "parse");
    try {
      expect(((await readToEnd(answer)).rows as unknown[]).length).toBe(1000);
      expect(parse.mock.calls.reduce((sum, [text]) => sum + text.length, 0)).toBeLessThan(1.5 * body.length);
    } finally {
      parse.mockRestore();
    }
  });

  test("show a list of too many items as the text it came as, and say in which places", async () => {
    const list = `[${"1,".repeat(600_000)}1]`;
    const head = '["a","b","a"],["LONG","ARRAY<LONG>","ARRAY<LONG>"],["BIGINT","ARRAY","ARRAY"]';
    const read = async (...rows: string[]) => {
      const { answer } = answerOver([Buffer.from(`[${[head, ...rows].join()}]`)]);
      return { rows: (await readToEnd(answer)).rows, textPlaces: [...answer.textPlaces] };
    };

    expect(await read("[1,[1],[2]]", `[2,[1],${list}]`, "[3,null,[]]")).toEqual({
      rows: [
        [1, [1], [2]],
        [2, "[1]", list],
        [3, null, []],
      ],
      textPlaces: [1, 2],
    });
    expect((await read("[1,[1],[2]]")).textPlaces).toEqual([]);
  });

  test("count their own bytes, without the description of the columns", async () => {
    const names = "n".repeat(1000);
    const parts = [`[["${names}"],["LONG"],`, '["BIGINT"]', ',["x"],["y"]', "]"].map((part) => Buffer.from(part));
    const { answer } = answerOver(parts);

    await readToEnd(answer);

    expect(answer.rowBytes).toBe(',["x"],["y"]'.length);
  });
});

describe("a failure", () => {
  test("lets go of the body, ends the statement once, and is what every later read fails with", async () => {
    const { answer, seen } = answerOver([Buffer.from(`[${HEAD},[1],`), Buffer.from('[2,"two"]]')]);

    const failures = [await readToEnd(answer), await readToEnd(answer)];
    await answer.stop();

    expect(failures[0]).toEqual(failures[1]!);
    expect((failures[0]!.failure as { message: string }).message).toBe(
      "Druid answered a row with 1 values for 2 columns, so the result cannot be read",
    );
    expect(seen).toMatchObject({ abandoned: 1, isKnown: true, closed: 2, stopped: true });
    // A server that is writing the rows ends with its connection, and is asked for no more than it has to do.
    expect(seen.order.slice(0, 4)).toEqual(["closed", "stopped", "abandoned", "over"]);
  });

  test("of a read that waited while the answer was let go of is the first reason, not the connection's", async () => {
    const waiting = Promise.withResolvers<never>();
    const { answer, seen } = answerOver([() => waiting.promise as never]);
    const read = failureFrom(answer.read());
    await Promise.resolve();

    await answer.stop();
    waiting.reject(new DruidTransportError("the connection was cut"));

    const reason = "Druid request failed: The result was closed, so no more of it is read";
    expect(await read).toBe(reason);
    expect(await failureFrom(answer.read())).toBe(reason);
    expect(seen.abandoned).toBe(1);
  });

  test("a refusal by the server leaves nothing to end", async () => {
    const { answer, seen } = answerOver([Buffer.from('{"errorMessage":"/ by zero","category":"UNCATEGORIZED"}')], {
      status: 500,
    });

    expect((await readToEnd(answer)).failure).toMatchObject({ message: "/ by zero", kind: "query" });
    expect(seen).toMatchObject({ abandoned: 0, over: 1 });
  });

  test.each([
    [504, "<html>504 Gateway Time-out</html>"],
    [502, ""],
    [503, '{"message":"no healthy upstream"}'],
  ])(
    "one with %d by whatever stands before the server ends the statement, which may still run",
    async (status, body) => {
      const { answer, seen } = answerOver([Buffer.from(body)], { status });

      expect((await readToEnd(answer)).failure).toMatchObject({ kind: "database" });
      expect(seen).toMatchObject({ abandoned: 1, isKnown: true, over: 1 });
    },
  );

  /** Whether the statement whose request failed as `failure` was known to the server each time its end was asked for. */
  async function endsAfter(failure: DruidTransportError): Promise<boolean[]> {
    const ends: boolean[] = [];
    const answer = new StatementAnswer(
      {
        send: () => Promise.reject(failure),
        abandon: async (sentAt) => {
          ends.push(sentAt === null);
        },
        over: () => {},
      },
      false,
    );
    expect(await failureFrom(answer.read())).toBe(failure.message);
    return ends;
  }

  test.each(["refused", "not-found", "tls", "redirect"] as const)(
    "of a connection that never opened (%s) leaves nothing to end",
    async (failure) => {
      expect(await endsAfter(new DruidTransportError("no connection", undefined, undefined, null, failure))).toEqual(
        [],
      );
    },
  );

  test.each(["reset", "timed-out"] as const)(
    "of a connection that may have been open (%s) ends the statement, which the server knows or has lost",
    async (failure) => {
      expect(await endsAfter(new DruidTransportError("no connection", undefined, undefined, null, failure))).toEqual([
        true,
      ]);
    },
  );

  test("of a request that was stopped before an answer ends a statement the server may not know yet", async () => {
    expect(await endsAfter(new DruidTransportError("cancelled"))).toEqual([false]);
    expect(await endsAfter(new DruidDeadlineError("late"))).toEqual([false]);
  });
});

/** The message `call` failed with. */
async function failureFrom(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("the call answered where it had to fail");
}

describe("an answer that ends early after its rows waited", () => {
  test.each([
    [29_999, INCOMPLETE],
    [
      30_000,
      "Druid ended the response in the middle of the result, whose rows had waited 30 seconds to be read: the statement's time limit counts that wait, and a server or a proxy on the way may close an answer that nobody reads. Run the statement again, and read its rows without a long pause.",
    ],
  ])("%d ms says so", async (waited, message) => {
    let now = 500_000;
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    try {
      const { answer } = answerOver([
        Buffer.from(`[${HEAD},[1,"one"],`),
        () => {
          // The time the server takes for a part is no wait of the rows.
          now += 100_000;
          return Buffer.from('[2,"two"],');
        },
        Buffer.from('[3,"three"],'),
      ]);
      await answer.read();
      now += waited;
      await answer.read();
      await answer.read();

      expect(await failureFrom(answer.read())).toBe(message);
    } finally {
      clock.mockRestore();
    }
  });

  test("leaves another failure as it is", async () => {
    let now = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    try {
      const { answer } = answerOver([Buffer.from(`[${HEAD},[1,"one"],`), Buffer.from("[2],")]);
      await answer.read();
      now += 60_000;

      expect(await failureFrom(answer.read())).toContain("a row with 1 values for 2 columns");
    } finally {
      clock.mockRestore();
    }
  });
});

describe("a bound", () => {
  /** `bytes` cut into parts of 64 KiB, the first of `first` bytes. */
  const cut = (bytes: Buffer, first: number): Buffer[] => {
    const parts = [bytes.subarray(0, first)];
    for (let at = first; at < bytes.length; at += 65_536) parts.push(bytes.subarray(at, at + 65_536));
    return parts;
  };
  const filled = (before: string, length: number, after: string): Buffer =>
    Buffer.concat([Buffer.from(before), Buffer.alloc(length, "x"), Buffer.from(after)]);
  /** The answer of one row that takes `bytes` as the server sends it, brackets and quotes with it. */
  const oneRow = (bytes: number) => filled('[["v"],["STRING"],["VARCHAR"],["', bytes - 4, '"]]\n');
  const ROW_REFUSED =
    "One row of the result is larger than 32 MiB and cannot be read here, so the result was not read further. Select fewer columns, or a part of the largest value, for example with SUBSTRING().";
  const WHOLE_REFUSED =
    "Druid answered one of Studio's own reads with more than 32 MiB, so it was not read to its end. Ask for less at once, such as one datasource in the place of all of them, or read the system table with a statement of your own.";
  const BESIDE_REFUSED =
    "Druid sent more than 8 MiB beside the rows of the result, so it was not read. Select fewer columns.";

  // The last one ends with the row's own bracket, before what says that the row is over.
  test.each([1, 33, 1000, 65_536, '[["v"],["STRING"],["VARCHAR"],'.length + PAGE_MAX_BYTES])(
    "one row may take 32 MiB to the byte, a first part of %d bytes",
    async (first) => {
      const { answer } = answerOver(cut(oneRow(PAGE_MAX_BYTES), first));
      const { rows } = await readToEnd(answer);
      expect(String((rows as [[string]])[0][0])).toHaveLength(PAGE_MAX_BYTES - 4);

      const past = answerOver(cut(oneRow(PAGE_MAX_BYTES + 1), first));
      expect((await readToEnd(past.answer)).failure).toMatchObject({ message: ROW_REFUSED, kind: "database" });
      expect(past.seen).toMatchObject({ abandoned: 1, stopped: true });
    },
  );

  test("an answer read whole may take 32 MiB to the byte, over all its elements", async () => {
    const head = '["v"],["STRING"],["VARCHAR"]';
    const half = PAGE_MAX_BYTES / 2;
    const of = (bytes: number) =>
      filled(`[${head},["${"x".repeat(half)}"],["`, bytes - head.length - half - 10, '"]]\n');
    const read = async (bytes: number) => readToEnd(answerOver(cut(of(bytes), 40), { isWhole: true }).answer);

    expect(((await read(PAGE_MAX_BYTES)).rows as unknown[]).length).toBe(2);
    expect((await read(PAGE_MAX_BYTES + 1)).failure).toMatchObject({ message: WHOLE_REFUSED, kind: "database" });
  });

  test.each([1, 1000])("what describes the columns may take 8 MiB to the byte, a first part of %d", async (first) => {
    const read = async (bytes: number) => {
      const [before, after] = ['[["', '"],["STRING"],["VARCHAR"]'];
      const body = filled(before, bytes - before.length - after.length, `${after},["v"]]`);
      return readToEnd(answerOver(cut(body, first)).answer);
    };

    expect((await read(8 * MIB)).rows).toEqual([["v"]]);
    expect((await read(8 * MIB + 1)).failure).toMatchObject({ message: BESIDE_REFUSED, kind: "database" });
  });

  test("a body that is no list may take 8 MiB, and so may what follows the list", async () => {
    const read = async (body: Buffer) => readToEnd(answerOver(cut(body, 1000)).answer);
    const error = (bytes: number) => filled('{"errorMessage":"', bytes - 19, '"}');
    const spaces = (bytes: number) => Buffer.concat([Buffer.from(`[${HEAD}]`), Buffer.alloc(bytes - 2, " ")]);

    expect((await read(error(8 * MIB))).failure).toMatchObject({ message: "x".repeat(8 * MIB - 19) });
    expect((await read(error(8 * MIB + 1))).failure).toMatchObject({ message: BESIDE_REFUSED });
    expect((await read(spaces(8 * MIB))).rows).toEqual([]);
    expect((await read(spaces(8 * MIB + 1))).failure).toMatchObject({ message: BESIDE_REFUSED });
  });

  test("a row is announced once 1 MiB of it came, once, and none of an answer read whole", async () => {
    const said = async (bytes: number, isWhole = false) => {
      const { answer } = answerOver([oneRow(2 * MIB).subarray(0, bytes), ...cut(oneRow(2 * MIB).subarray(bytes), 5)], {
        isWhole,
      });
      const sizes: (number | undefined)[] = [];
      // oxlint-disable-next-line no-await-in-loop -- one part after the other.
      for (; !answer.ended; sizes.push(answer.nextRowBytes)) await answer.read();
      return { first: sizes[0], count: sizes.filter((size) => size !== undefined).length };
    };
    const before = '[["v"],["STRING"],["VARCHAR"],'.length;

    expect(await said(before + BATCH_MAX_BYTES)).toEqual({ first: PAGE_MAX_BYTES, count: 1 });
    expect((await said(before + BATCH_MAX_BYTES - 1)).first).toBeUndefined();
    expect((await said(before + BATCH_MAX_BYTES, true)).count).toBe(0);
  });
});
