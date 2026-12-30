/** The frame of an answer over every one the versions were captured to give: what is read in parts is what is there. */
import { describe, expect, test } from "bun:test";
import { memberOf, outputOf, tableOf } from "../../src/answer";
import { Frame } from "../../src/frame";
import { AnswerRows } from "../../src/rows";
import { captures, VERSIONS } from "../helpers/captures";

async function readIn(text: string, size: number) {
  const bytes = Buffer.from(text, "utf8");
  let at = 0;
  const rows = new AnswerRows({
    answer: {
      read: async () => (at >= bytes.length ? null : bytes.subarray(at, (at += size))),
      close: () => undefined,
    },
    failure: () => new Error("an error") as never,
  });
  await rows.begin(() => undefined);
  const got: (readonly unknown[])[] = [];
  for (let done = rows.columns === undefined; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- one pull after the other.
    const batch = await rows.next();
    got.push(...batch.rows);
    done = batch.done === true;
  }
  return { columns: rows.columns, rows: got, affected: rows.affected };
}

describe.each(VERSIONS)("each answer of GreptimeDB %s", (version) => {
  const answered = captures(version).filter(({ status }) => status === 200);

  test("is read in parts of any size as it is read whole", async () => {
    expect(answered.length).toBeGreaterThan(90);
    for (const { sql, text } of answered) {
      const body: unknown = JSON.parse(text);
      const output = outputOf(body);
      const isTable = output !== undefined && "records" in output;
      // The numbers of the text keep their digits, which `JSON.parse` would not.
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      const whole = await readIn(text, text.length * 4);
      if (isTable) expect([sql, whole.rows.length]).toEqual([sql, tableOf({ body }).rows.length]);
      else expect(whole.affected).toBe(memberOf(output, "affected") as number);
      for (const size of [1, 7, 64, 65, 200]) {
        // oxlint-disable-next-line no-await-in-loop -- as above.
        expect([sql, size, await readIn(text, size)]).toEqual([sql, size, whole]);
      }
    }
  });
});

test("the frame tells what it holds, so that it can be bounded", () => {
  const frame = new Frame();
  expect(frame.head).toBeUndefined();
  expect(frame.take(Buffer.from('{"output":[{"rec'))).toEqual([]);
  expect(frame.take(Buffer.from(`ords":{"schema":{},"rows":[[1],["${"x".repeat(200)}`))).toEqual([[1]]);
  expect(frame.head).toBe('{"schema":{},"rows":[]}');
  expect(frame.unfinished).toBeGreaterThan(100);
  const other = new Frame();
  other.take(Buffer.from('{"code":'));
  other.take(Buffer.from("1}"));
  expect([other.head, other.rest, other.end().end]).toEqual([undefined, 10, { text: '{"code":1}' }]);
  expect(new Frame().end()).toEqual({ rows: [], end: { text: "" } });
});
