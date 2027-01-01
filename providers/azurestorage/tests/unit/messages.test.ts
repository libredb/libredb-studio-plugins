/** The messages a peek shows, and which of them are base64 of a text. */
import { describe, expect, test } from "bun:test";
import type { AzureRequest } from "../../src/requests";
import { decodedText, peekMessages } from "../../src/messages";
import { LEFT_IN_PLACE, MAY_BE_MORE } from "../../src/notices";
import { bodyOf, CAPTURES } from "../helpers/captures";
import { pageOf } from "../helpers/paged";

const answer = (bytes: Buffer) => ({ headers: new Map<string, string>(), headersCut: false, bytes, text: "" });
const message = (text: string) =>
  `<QueueMessage><MessageId>i</MessageId><DequeueCount>2</DequeueCount><MessageText>${text}</MessageText></QueueMessage>`;
const queue = (inner: string) => Buffer.from(`<QueueMessagesList>${inner}</QueueMessagesList>`);

async function peeked(bytes: Buffer, limit?: number) {
  const sent: AzureRequest[] = [];
  const { source, notices } = await peekMessages(
    async (request) => {
      sent.push(request);
      return answer(bytes);
    },
    { read: "messages", queue: "jobs", ...(limit === undefined ? {} : { limit }) },
  );
  return { rows: (await pageOf(source, 100)).rows, rowCount: source.rowCount, notices, sent };
}

test("the captured messages are rows in the order of the queue", async () => {
  const { rows, rowCount, notices, sent } = await peeked(bodyOf(CAPTURES.peek));
  expect(sent).toEqual([{ row: "peek", queue: "jobs", count: 32 }]);
  expect(rowCount).toBe(7);
  expect(rows.map(([text]) => text)).toEqual([
    "plain text <b> & ü",
    "eyJvcmRlciI6IDEsICJjdXN0b21lciI6ICLDqSJ9",
    '{"order": 2}',
    "AP8B/gg=",
    "test",
    "line\none",
    "",
  ]);
  expect(rows.map(([, decoded]) => decoded)).toEqual([
    undefined,
    '{"order": 1, "customer": "é"}',
    ...Array(5).fill(undefined),
  ]);
  const time = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  expect(rows[0]!.slice(2)).toEqual([time, time, 0, expect.stringMatching(/^[0-9a-f-]{36}$/)]);
  expect(notices).toEqual([LEFT_IN_PLACE]);
});

test("32 messages are what a queue shows at most, so there may be more", async () => {
  const full = await peeked(queue(message("a").repeat(32)));
  expect(full.notices).toEqual([LEFT_IN_PLACE, MAY_BE_MORE]);
  expect(full.rows[0]).toEqual(["a", undefined, undefined, undefined, 2, "i"]);
  const some = await peeked(queue(message("a").repeat(5)), 5);
  expect(some.sent).toEqual([{ row: "peek", queue: "jobs", count: 5 }]);
  expect(some.notices).toEqual([LEFT_IN_PLACE]);
});

describe("a text that was written as base64", () => {
  const base64 = (bytes: string | Uint8Array) => Buffer.from(bytes as string).toString("base64");
  test.each([
    [base64("hello world"), "hello world"],
    [base64("tab\tline\r\n"), "tab\tline\r\n"],
    [base64("日本語"), "日本語"],
    [base64("\uFEFFmark"), "\uFEFFmark"],
  ])("%s is shown decoded", (text, decoded) => {
    expect(decodedText(text)).toBe(decoded);
  });

  test.each([
    ["the word test", "test"],
    ["a word of eight letters whose bytes are no text", "password"],
    ["bytes that are no text", base64(Uint8Array.of(0, 255, 1, 254, 8, 9))],
    ["a text with a control character", base64("a\u0000bcdef")],
    ["another spelling of the same bytes", "aGVsbG8gd29ybGR="],
    ["no padding", "aGVsbG8gd29ybGQ"],
    ["a line break inside", "aGVsbG8g\nd29ybGQ="],
    ["the letters of an address", "aGVsbG8gd29-bGQ_"],
    ["a long text of none", "x".repeat(65_535)],
  ])("%s is left as it is", (_what, text) => {
    expect(decodedText(text)).toBeUndefined();
  });
});
