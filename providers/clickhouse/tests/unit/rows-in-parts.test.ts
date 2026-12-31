/**
 * The reader of an answer that comes in parts (`readInParts`), held to what `readResponse` makes of the same answer
 * read whole: every kind of answer is cut at every byte, and at every three bytes at once, and the two must agree on
 * the rows, the columns, the counts, the time and the failure. Then the bounds, which only the first has.
 *
 * The answers are written as ClickHouse 26.7.1.1315 wrote them, the failure in the middle of the rows with the CR LF
 * of its fence. Such a body never ends there, so its last read here fails as a cut connection does.
 */
import { describe, expect, test } from "bun:test";
import {
  BATCH_MAX_BYTES,
  PAGE_MAX_BYTES,
  ROW_MAX_PARTS,
  ROW_QUEUE_BYTES,
  ROW_QUEUE_ROWS,
} from "@libredb/provider-sdk/calls";
import {
  COLUMNS_TOO_LARGE,
  type ClickHouseResponse,
  type ClickHouseResponseInParts,
  OWN_FORMAT_TOO_LARGE,
  positionalRows,
  readInParts,
  readResponse,
  readWhole,
  type ResponseHeaderName,
  ROW_TOO_LARGE,
} from "../../src/results";
import {
  ClickHouseBodyLimitError,
  ClickHouseCutAnswerError,
  type ClickHousePartsResult,
  ClickHouseTransportError,
} from "../../src/transport";
import { answerInParts } from "../helpers/scripted-server";

const TAG = "tiftzgbybyhbyujr";
const MIB = 1024 * 1024;
const BOOM =
  "Code: 395. DB::Exception: boom: while executing 'FUNCTION throwIf(...)'. (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO)";

type Headers = Partial<Record<ResponseHeaderName, string>>;

const JSON_HEADERS: Headers = {
  "x-clickhouse-format": "JSONCompact",
  "x-clickhouse-summary": '{"written_rows":"0","elapsed_ns":"58781261"}',
  "x-clickhouse-exception-tag": TAG,
};

function response(text: string, headers: Headers = JSON_HEADERS, status = 200): ClickHouseResponse {
  return { status, header: (name) => headers[name], text };
}

const META =
  '{\n\t"meta":\n\t[\n\t\t{ "name": "a", "type": "Float64" },\n\t\t{ "name": "b.x", "type": "String" },\n\t\t{ "name": "b.x", "type": "Map(String, Array(Float32))" }\n\t],\n\n\t"data":\n\t[\n';
const ROWS =
  '\t\t["inf", "]}\\"[{,\\\\", {"k":["nan",1.5]}],\n\t\t[1.5, "çığ 日本 𝄞 \\u0000", {}],\n\t\t[null, "__exception__\\r\\n", {"__proto__":["-inf"]}]';
const END = '\n\t],\n\n\t"rows": 3,\n\n\t"statistics":\n\t{\n\t\t"elapsed": 0.25\n\t}\n}\n';
const TOTALS = `\n\t],\n\n\t"totals": ["inf", "]", {"data": [[1]]}],\n\n\t"rows": 3\n}\n`;
/** What 26.7.1.1315 ends an envelope with under `http_write_exception_in_output_format`, and 24.8 and 25.3 by default. */
const EXCEPTION_MEMBER = `\n\t],\n\n\t"rows": 3,\n\n\t"exception": ${JSON.stringify(`${BOOM} (version 26.7.1.1315 (official build))`)}\n}\n`;
const fence = (lineEnd: string, message = BOOM) =>
  `${lineEnd}__exception__${lineEnd}${TAG}${lineEnd}${message} (version 26.7.1.1315 (official build))\n288 ${TAG}${lineEnd}__exception__${lineEnd}`;

const NO_SUMMARY: Headers = { "x-clickhouse-format": "JSONCompact" };
const CSV: Headers = { ...JSON_HEADERS, "x-clickhouse-format": "CSV" };

const ANSWERS: readonly [string, ClickHouseResponse][] = [
  ["rows with quotes, brackets, wide characters and nested values", response(META + ROWS + END)],
  ["rows and totals", response(META + ROWS + TOTALS)],
  ["the time where no header states it", response(META + ROWS + END, NO_SUMMARY)],
  ["no rows", response(`${META}${END}`)],
  ["an empty list on one line", response('{"meta":[{"name":"a","type":"UInt8"}],"data":[],"rows":0}')],
  ["no columns and no list", response("{}")],
  ["a list that is none", response('{"meta":[],"data":null}')],
  ["a write", response("", { "x-clickhouse-summary": '{"written_rows":"7","elapsed_ns":"1000000"}' })],
  ["a failure in the middle of the rows", response(META + ROWS + fence("\r\n"))],
  ["the same with bare line feeds", response(META + ROWS + fence("\n"))],
  ["a failure whose message is empty", response(META + ROWS + `\r\n__exception__\r\n${TAG}\r\n`)],
  ["a failure in a member of the envelope", response(META + ROWS + EXCEPTION_MEMBER)],
  ["the same before any row", response(META + EXCEPTION_MEMBER)],
  ["a refused statement told in an envelope", response(META + EXCEPTION_MEMBER, JSON_HEADERS, 500)],
  ["a failure behind a fence the server sent no tag for", response(META + ROWS + fence("\r\n"), NO_SUMMARY)],
  ["an envelope that ends in its middle", response(META + ROWS)],
  ["a row that ends in its middle", response(META + ROWS.slice(0, -8))],
  ["a row that is no JSON", response(`${META}[1.5, x, {}]${END}`)],
  ["what is no JSON", response("<html>proxy</html>")],
  ["what is no object", response("[1, 2]")],
  ["a second object", response(`${META}${ROWS}${END}{}`)],
  ["a row that is none", response('{"meta":[{"name":"a","type":"UInt8"}],"data":[[1],{"a":1}]}')],
  ["a row of another width", response('{"meta":[{"name":"a","type":"UInt8"}],"data":[[1],[1,2]]}')],
  ["rows without columns", response('{"data":[[1]]}')],
  ["a text in the statement's own format", response("1,çığ\n2,__exception__\r\n", CSV)],
  ["an empty text in it", response("", CSV)],
  ["a failure in the middle of it", response(`1,2\n${fence("\r\n")}`, CSV)],
  ["a refused statement", response(`${BOOM} (version 26.7)\n`, { "x-clickhouse-exception-code": "395" }, 500)],
  ["a half-built result before the refusal", response(META + ROWS + BOOM, {}, 500)],
  ["a failing status with no body", response("", {}, 502)],
];

/** What a reader answered or threw, in one form for both of them. */
async function told(read: () => unknown): Promise<unknown> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof ClickHouseTransportError)) throw error;
    const { name, message, code } = error;
    return { name, message, code };
  }
}

const readAtOnce = (whole: ClickHouseResponse) =>
  told(() => {
    const read = readResponse(whole);
    return { ...read, rows: positionalRows(read) };
  });

const inPlain = ({ coming, ...result }: ClickHousePartsResult) => {
  expect(coming).toBeNull();
  return result;
};

/** `whole` in the parts `cuts` make of its bytes. */
function cutAt(whole: ClickHouseResponse, ...cuts: number[]): ReturnType<typeof answerInParts> {
  const bytes = Buffer.from(whole.text);
  const places = [0, ...cuts, bytes.length];
  return answerInParts(
    whole,
    places.slice(1).map((end, index) => bytes.subarray(places[index], end)),
  );
}

/** An answer of `parts`, each made as it is read, and then the end of the body or `failure`. */
function answerOf(parts: Iterable<Buffer>, headers: Headers = JSON_HEADERS, failure?: Error, status = 200) {
  const left = parts[Symbol.iterator]();
  const answer = {
    status,
    header: (name: ResponseHeaderName) => headers[name],
    closed: 0,
    read: async () => {
      const { value, done } = left.next() as IteratorResult<Buffer, undefined>;
      if (!done) return value;
      if (failure !== undefined) throw failure;
      return null;
    },
    close: () => {
      answer.closed += 1;
    },
  };
  return answer satisfies ClickHouseResponseInParts;
}

function* repeated(first: string, part: Buffer, times: number, last = ""): Generator<Buffer> {
  yield Buffer.from(first);
  for (let index = 0; index < times; index += 1) yield part;
  if (last !== "") yield Buffer.from(last);
}

describe("an answer in parts is the one read whole", () => {
  test.each(ANSWERS)("%s, cut at every byte", async (_name, whole) => {
    const expected = await readAtOnce(whole);
    const { length } = Buffer.from(whole.text);
    for (let cut = 0; cut <= length; cut += 1) {
      // The cut is named by the failure: `toEqual` alone would not say where it was.
      const seen = await told(async () => inPlain(await readInParts(cutAt(whole, cut), true)));
      expect({ cut, seen }).toEqual({ cut, seen: expected });
    }
  });

  test.each(ANSWERS)("%s, a few bytes at a time", async (_name, whole) => {
    const expected = await readAtOnce(whole);
    const { length } = Buffer.from(whole.text);
    for (const step of [1, 2, 3, 7]) {
      const cuts = Array.from({ length: Math.floor(length / step) }, (_, index) => (index + 1) * step);
      const seen = await told(async () => inPlain(await readInParts(cutAt(whole, ...cuts), true)));
      expect({ step, seen }).toEqual({ step, seen: expected });
    }
  });

  test.each(ANSWERS)("%s, read whole from its parts", async (_name, whole) => {
    const seen = await told(async () => {
      const read = await readWhole(cutAt(whole, Math.floor(Buffer.from(whole.text).length / 2)), MIB, "too large");
      return { ...read, rows: positionalRows(read) };
    });
    expect(seen).toEqual(await readAtOnce(whole));
  });

  test("a failure in a member of the envelope is told as one behind the fence is", async () => {
    const seen = await told(() => readInParts(cutAt(response(META + ROWS + EXCEPTION_MEMBER)), true));
    expect(seen).toEqual({ name: "FUNCTION_THROW_IF_VALUE_IS_NON_ZERO", message: BOOM, code: 395 });
  });

  test("the connection closed behind the exception ends it, and one lost elsewhere is a cut", async () => {
    const cut = () => new ClickHouseCutAnswerError("cut");
    const trailer = Buffer.from(META + ROWS + fence("\r\n"));

    expect(await told(() => readInParts(answerOf([trailer], JSON_HEADERS, cut()), true))).toMatchObject({
      message: BOOM,
      code: 395,
    });
    expect(
      await told(() => readInParts(answerOf([Buffer.from(META + ROWS)], JSON_HEADERS, cut()), true)),
    ).toMatchObject({ message: "cut", code: 0 });
    const other = new ClickHouseTransportError("cancelled", 0);
    expect(await told(() => readInParts(answerOf([trailer], JSON_HEADERS, other), true))).toMatchObject({
      message: "cancelled",
    });
  });
});

describe("the first part", () => {
  const row = `${"[1]"},`;
  const head = '{"meta":[{"name":"a","type":"UInt8"}],"data":[';

  test("is full at the queue's rows or its bytes, and the rest is read as it is asked for", async () => {
    const small = Buffer.from(row.repeat(1000));
    const byRows = await readInParts(answerOf(repeated(head, small, 20, "[2]]}")), true);
    expect(byRows.rows).toHaveLength(ROW_QUEUE_ROWS);
    expect([byRows.fieldNames, byRows.executionTimeMs]).toEqual([["a"], 58.781261]);
    const later = await byRows.coming!.read();
    expect([later.rows.length, later.done, byRows.coming!.count]).toEqual([1000, false, ROW_QUEUE_ROWS + 1000]);

    const wide = Buffer.from(`["${"x".repeat(ROW_QUEUE_BYTES / 4)}"],`);
    const byBytes = await readInParts(answerOf(repeated(head, wide, 20, '["x"]]}')), true);
    expect(byBytes.rows).toHaveLength(4);
  });

  test("the rows after it are skipped, and a statement that may write is never let go of", async () => {
    const small = Buffer.from(row.repeat(1000));
    const answer = answerOf(repeated(head, small, 20, "[2]]}"));
    const { coming } = await readInParts(answer, false);

    await coming!.leave();

    expect(answer.closed).toBe(0);
    expect(await answer.read()).toBeNull();
    const reading = answerOf(repeated(head, small, 20, "[2]]}"));
    await (await readInParts(reading, true)).coming!.leave();
    expect(reading.closed).toBe(1);
  });
});

describe("a large row", () => {
  const head = '{"meta":[{"name":"a","type":"String"}],"data":[';
  const block = Buffer.from("x".repeat(MIB / 4));
  const ANNOUNCED = { rows: [], done: false, nextRowBytes: PAGE_MAX_BYTES };

  /** The answer's parts, and how many of them were read. */
  function counted(...parts: readonly (string | Buffer)[]) {
    const taken = { parts: 0 };
    function* each(): Generator<Buffer> {
      for (const part of parts) {
        taken.parts += 1;
        yield Buffer.from(part);
      }
    }
    return { taken, answer: answerOf(each()) };
  }
  const blocks = (times: number): Buffer[] => Array.from({ length: times }, () => block);

  test("among the first is announced to the first pull, and no more of it is read before the next", async () => {
    const { taken, answer } = counted(`${head}["`, ...blocks(8), '"]]}');
    const { rows, coming } = await readInParts(answer, true);

    expect(rows).toEqual([]);
    expect(taken.parts).toBe(5);
    expect(await coming!.read()).toEqual(ANNOUNCED);
    expect(taken.parts).toBe(5);
    const { rows: read, done } = await coming!.read();
    expect([read.length, (read[0]![0] as string).length, done]).toEqual([1, 2 * MIB, false]);
    expect(await coming!.read()).toEqual({ rows: [], done: true });
    expect(coming!.count).toBe(1);
  });

  test("behind others is announced after them, each large one once", async () => {
    const { answer } = counted(
      `${head}["a"],["`,
      ...blocks(8),
      '"],["b"],["',
      ...blocks(8),
      '"],["',
      ...blocks(3),
      '"]]}',
    );
    const { rows, coming } = await readInParts(answer, true);
    expect(rows).toEqual([["a"]]);

    const seen: unknown[] = [];
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- one batch after the other, as a host pulls.
      const batch = await coming!.read();
      seen.push([batch.rows.map(([cell]) => (cell as string).length), batch.nextRowBytes]);
      done = batch.done;
    }

    expect(seen).toEqual([
      [[], PAGE_MAX_BYTES],
      [[2 * MIB, 1], undefined],
      [[], PAGE_MAX_BYTES],
      [[2 * MIB], undefined],
      // Under a batch: it is read like any other.
      [[(3 * MIB) / 4], undefined],
      [[], undefined],
    ]);
  });

  test("with very many items shows its lists and maps as text, whose places are said", async () => {
    const list = `[${Array.from({ length: ROW_MAX_PARTS + 1 }, () => '"nan"').join(",")}]`;
    const columns = ["Array(Float64)", "String", "Map(String, Float64)"].map((type, at) => ({ name: `c${at}`, type }));
    const { answer } = counted(
      `{"meta":${JSON.stringify(columns)},"data":[[["nan"],"x",{"k":"inf"}],[`,
      ...Array.from({ length: Math.ceil(list.length / 65_536) }, (_, at) => list.slice(at * 65_536, (at + 1) * 65_536)),
      ',"y",{"k":"inf"}],[["-inf"],"z",{}]]}',
    );
    const { rows, coming } = await readInParts(answer, true);
    const read = [...rows];
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- one batch after the other, as a host pulls.
      const batch = await coming!.read();
      read.push(...batch.rows);
      done = batch.done;
    }

    expect([read[0], read[2]]).toEqual([
      [["NaN"], "x", { k: "Infinity" }],
      [["-Infinity"], "z", {}],
    ]);
    expect([read[1]![0] === list, ...read[1]!.slice(1)]).toEqual([true, "y", '{"k":"inf"}']);
    expect([...coming!.textPlaces]).toEqual([0, 2]);
  });

  test("of very many maps whose keys are numbers takes little more memory than its text", async () => {
    // Made key by key, they do not fit the child, and would take their memory from this process.
    const { outputs } = await Bun.build({
      entrypoints: [`${import.meta.dir}/../helpers/number-key-maps.ts`],
      target: "node",
    });
    const child = Bun.spawn(["node", "--max-old-space-size=96", "--input-type=module", "-"], {
      stdin: outputs[0]!,
      stderr: "ignore",
      timeout: 20_000,
    });
    expect(await new Response(child.stdout).text()).toBe('{"maps":69000,"last":{"1000":"Infinity"}}');
  });

  test("that begins in the part another ends in is announced with that one", async () => {
    const { answer } = counted(
      head,
      `["${"x".repeat(ROW_QUEUE_BYTES)}"],`,
      `["b"],["${"x".repeat(BATCH_MAX_BYTES)}`,
      '"]]}',
    );
    const { coming } = await readInParts(answer, true);

    expect(await coming!.read()).toEqual({ rows: [["b"]], done: false, nextRowBytes: PAGE_MAX_BYTES });
    expect((await coming!.read()).rows).toHaveLength(1);
  });
});

describe("the bounds of an answer in parts", () => {
  const block = Buffer.from("x".repeat(MIB));

  /** An answer of `first`, then as many bytes more as make `bytes` with the `counted` ones, and then `last`. */
  const filled = (first: string, counted: number, bytes: number, last: string) => {
    const text = Buffer.alloc(bytes - counted, "x");
    const parts = Array.from({ length: Math.ceil(text.length / MIB) }, (_, at) =>
      text.subarray(at * MIB, (at + 1) * MIB),
    );
    return answerOf([Buffer.from(first), ...parts, Buffer.from(last)]);
  };
  /** Reads `answer` to its end, and answers how many rows it had. */
  async function countOf(answer: ReturnType<typeof answerOf>): Promise<number> {
    const { rows, coming } = await readInParts(answer, true);
    let count = rows.length;
    for (let done = coming === null; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- one batch after the other, as a host pulls.
      const batch = await coming!.read();
      count += batch.rows.length;
      done = batch.done;
    }
    return count;
  }
  /** Reads `answer` as a host does, to its end or its failure. */
  async function readOn(answer: ReturnType<typeof answerOf>, readsOnly: boolean): Promise<void> {
    const { coming } = await readInParts(answer, readsOnly);
    // oxlint-disable-next-line no-await-in-loop -- one batch after the other, as a host pulls.
    for (let done = coming === null; !done;) ({ done } = await coming!.read());
  }

  /** The failure of a read, which has to be a bound's, and how often the answer was let go of. */
  async function refusal(answer: ReturnType<typeof answerOf>, readsOnly = true): Promise<[string, number]> {
    try {
      await readOn(answer, readsOnly);
    } catch (error) {
      if (error instanceof ClickHouseBodyLimitError) return [error.message, answer.closed];
      throw error;
    }
    throw new Error("the answer was read");
  }

  test("a row takes a page of 32 MiB, and one byte more is refused with what to select instead", async () => {
    // Columns of nearly their own bound, which are no part of the row.
    const head = `{"meta":[{"name":"${"n".repeat(15 * MIB)}","type":"String"}],"data":[`;
    expect(await countOf(filled(`${head}["`, 2, PAGE_MAX_BYTES, '"]]}'))).toBe(1);
    expect(await refusal(filled(`${head}["`, 2, PAGE_MAX_BYTES + 1, '"]]}'))).toEqual([ROW_TOO_LARGE, 1]);
  });

  test("the totals behind the rows take as much, and are refused past it", async () => {
    const [list, totals] = ['{"meta":[{"name":"a","type":"UInt8"}],"data":[', '[1]\n],"totals":["'];
    const counted = totals.length - "[1]\n".length;
    expect(await countOf(filled(list + totals, counted, PAGE_MAX_BYTES, '"]}'))).toBe(1);
    expect(await refusal(filled(list + totals, counted, PAGE_MAX_BYTES + MIB, '"]}'))).toEqual([ROW_TOO_LARGE, 1]);
  });

  test("columns take 16 MiB, and one byte more is refused", async () => {
    const first = '{"meta":[{"type":"String","name":"';
    const last = '"}],"data":[["x"]]}';
    expect(await countOf(filled(first, first.length, 16 * MIB, last))).toBe(1);
    expect(await refusal(filled(first, first.length, 16 * MIB + 1, last))).toEqual([COLUMNS_TOO_LARGE, 1]);
  });

  test("a refused statement that may write is read to its end first, and its own failure is told where it has one", async () => {
    const answer = answerOf(repeated(`${META}["`, block, 80));
    expect(await refusal(answer, false)).toEqual([ROW_TOO_LARGE, 0]);
    expect(await answer.read()).toBeNull();

    const text = answerOf(repeated("", block, 20), CSV);
    expect(await refusal(text, false)).toEqual([OWN_FORMAT_TOO_LARGE, 0]);

    const failing = answerOf(repeated(`${META}["`, block, 80, fence("\r\n")));
    expect(await told(() => readOn(failing, false))).toMatchObject({ message: BOOM });
  });

  test("of an exception behind a fence a mebibyte is held, and the part it is passed in", async () => {
    const answer = answerOf(repeated(`${META}${ROWS}${fence("\n").slice(0, -20)}`, block, 5));
    const { message } = (await told(() => readInParts(answer, true))) as { message: string };
    expect(message).toStartWith(BOOM);
    expect(message.length).toBeLessThan(2 * MIB);
    expect(await answer.read()).toBeNull();
  });

  test("of a refused statement's body only the end is held, where the exception is", async () => {
    // Neither a value that reads like one nor a member of a value is taken for it.
    for (const cell of [
      "",
      '["Code: 1. DB::Exception: a value",',
      '[{"exception": "Code: 1. DB::Exception: a value"},',
    ]) {
      const answer = answerOf(repeated(`${META}${cell}"`, block, 10, BOOM), {}, undefined, 500);
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      expect(await told(() => readInParts(answer, true)), cell).toMatchObject({ message: BOOM, code: 395 });
    }
  });

  test("a refusal longer than that keeps its beginning, where it says what failed", async () => {
    const begins = "Code: 6. DB::Exception: Cannot parse string 'xxx";
    const headers: Headers = { "x-clickhouse-exception-code": "6" };
    for (const [first, blocks] of [
      [begins, 5],
      [begins.slice(0, 3), 5],
      [begins, 1],
    ] as const) {
      const parts = [first, begins.slice(first.length)].filter((part) => part !== "").map((part) => Buffer.from(part));
      const answer = answerOf([...parts, ...Array.from({ length: blocks }, () => block)], headers, undefined, 400);
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      const { message, code } = (await told(() => readInParts(answer, true))) as { message: string; code: number };
      expect(message).toStartWith(begins);
      expect([message.length, code]).toEqual([MIB, 6]);
    }
  });

  test("one told in the envelope keeps it as well, wherever the text is cut", async () => {
    const begins = "Code: 6. DB::Exception: Cannot parse string '";
    const row = '[{"exception": "Code: 1. DB::Exception: a value"}, "\\"exception\\": \\"Code: 1."]';
    // One character of the value as the envelope holds it, and what it is.
    for (const [written, character] of [
      ["x", "x"],
      ["\\\\", "\\"],
      ['\\"', '"'],
      ["\\u0001", "\u0001"],
    ] as const) {
      for (let moved = 0; moved < written.length; moved += 1) {
        const said = `${begins}${"-".repeat(moved)}`;
        const part = Buffer.from(written.repeat(Math.ceil(MIB / written.length)));
        const answer = answerOf(
          repeated(
            `${META}${row}\n\t],\n\n\t"rows": 1,\n\n\t"exception": "${said}`,
            part,
            3,
            `' as UInt8 (version 24.8)"\n}\n`,
          ),
          JSON_HEADERS,
          undefined,
          500,
        );
        // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
        const { message, code } = (await told(() => readInParts(answer, true))) as { message: string; code: number };
        expect([message.slice(0, said.length), code]).toEqual([said, 6]);
        const repeats = message.slice(said.length);
        expect(repeats.length).toBeGreaterThan(MIB / written.length - 100);
        expect(repeats.length).toBeLessThanOrEqual(MIB / written.length);
        expect(repeats === character.repeat(repeats.length)).toBe(true);
      }
    }
  });

  test("an answer read whole past its caller's bound is let go of", async () => {
    const answer = answerOf(repeated(META, block, 10));
    expect(await told(() => readWhole(answer, 5 * MIB, "ask for less"))).toMatchObject({ message: "ask for less" });
    expect(answer.closed).toBe(1);
  });
});
