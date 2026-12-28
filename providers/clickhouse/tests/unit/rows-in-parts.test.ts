/**
 * The reader of an answer that comes in parts (`readInParts`), held to what `readResponse` makes of the same answer
 * read whole: every kind of answer is cut at every byte, and at every three bytes at once, and the two must agree on
 * the rows, the columns, the counts, the time and the failure. Then the bounds, which only the first has.
 *
 * The answers are written as ClickHouse 26.7.1.1315 wrote them, the failure in the middle of the rows with the CR LF
 * of its fence. Such a body never ends there, so its last read here fails as a cut connection does.
 */
import { describe, expect, test } from "bun:test";
import { ROW_QUEUE_BYTES, ROW_QUEUE_ROWS } from "@libredb/provider-sdk/calls";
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
  ["a failure behind a fence the server sent no tag for", response(META + ROWS + fence("\r\n"), NO_SUMMARY)],
  ["an envelope that ends in its middle", response(META + ROWS)],
  ["a row that ends in its middle", response(META + ROWS.slice(0, -8))],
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

describe("the bounds of an answer in parts", () => {
  const block = Buffer.from("x".repeat(MIB));

  /** The failure of a read, which has to be a bound's, and how often the answer was let go of. */
  async function refusal(answer: ReturnType<typeof answerOf>, readsOnly = true): Promise<[string, number]> {
    try {
      await readInParts(answer, readsOnly);
    } catch (error) {
      if (error instanceof ClickHouseBodyLimitError) return [error.message, answer.closed];
      throw error;
    }
    throw new Error("the answer was read");
  }

  test("a row of 64 MiB is refused with what to select instead", async () => {
    expect(await refusal(answerOf(repeated(`${META}["`, block, 80)))).toEqual([ROW_TOO_LARGE, 1]);
    // The totals are a row too.
    expect(await refusal(answerOf(repeated(`${META}${ROWS}],"totals":["`, block, 80)))).toEqual([ROW_TOO_LARGE, 1]);
  });

  test("columns of 16 MiB are refused", async () => {
    expect(await refusal(answerOf(repeated('{"meta":[{"name":"', block, 20)))).toEqual([COLUMNS_TOO_LARGE, 1]);
  });

  test("a refused statement that may write is read to its end first, and its own failure is told where it has one", async () => {
    const answer = answerOf(repeated(`${META}["`, block, 80));
    expect(await refusal(answer, false)).toEqual([ROW_TOO_LARGE, 0]);
    expect(await answer.read()).toBeNull();

    const text = answerOf(repeated("", block, 20), CSV);
    expect(await refusal(text, false)).toEqual([OWN_FORMAT_TOO_LARGE, 0]);

    const failing = answerOf(repeated(`${META}["`, block, 80, fence("\r\n")));
    expect(await told(() => readInParts(failing, false))).toMatchObject({ message: BOOM });
  });

  test("of a refused statement's body only the end is held, where the exception is", async () => {
    const answer = answerOf(repeated(META, block, 10, BOOM), {}, undefined, 500);
    expect(await told(() => readInParts(answer, true))).toMatchObject({ message: BOOM, code: 395 });
  });

  test("an answer read whole past its caller's bound is let go of", async () => {
    const answer = answerOf(repeated(META, block, 10));
    expect(await told(() => readWhole(answer, 5 * MIB, "ask for less"))).toMatchObject({ message: "ask for less" });
    expect(answer.closed).toBe(1);
  });
});
