/** The editor's text as one read, and the sentence for each text that is none. */
import { describe, expect, test } from "bun:test";
import { readRequest } from "../../src/request";

const refusal = (text: string) => {
  const request = readRequest(text);
  if (!("refusal" in request)) throw new Error(`was read: ${JSON.stringify(request)}`);
  return request.refusal.replace(/ Nothing was sent\.$/, "");
};
const NONE =
  'Write one of {"entities": {"table": "..."}}, {"blobs": {"container": "..."}} or {"messages": {"queue": "..."}}.';

test.each([
  [
    '{"entities": {"table": "orders", "filter": "a eq 1", "select": ["RowKey", "a b"], "limit": 1}}',
    { read: "entities", table: "orders", filter: "a eq 1", select: ["RowKey", "a b"], limit: 1 },
  ],
  [
    ' \n{"blobs": {"include": ["snapshots", "uncommittedblobs"], "container": "$web", "prefix": "2026/", "delimiter": "/"}}\n',
    { read: "blobs", container: "$web", prefix: "2026/", delimiter: "/", include: ["snapshots", "uncommittedblobs"] },
  ],
  ['{"messages": {"queue": "jobs", "limit": 32}}', { read: "messages", queue: "jobs", limit: 32 }],
])("%s", (text, request) => {
  expect(readRequest(text)).toEqual(request as never);
});

describe("a text that is no read", () => {
  test.each([
    "",
    "   ",
    "select 1",
    "{",
    "[]",
    "null",
    "{}",
    '{"entities": {"table": "a"}, "blobs": {"container": "b"}}',
    '{"entities": "orders"}',
    '{"entities": []}',
    `{"entities": ${"[".repeat(5_000)}${"]".repeat(5_000)}}`,
  ])("%#", (text) => {
    expect(refusal(text)).toBe(NONE);
  });

  test.each([
    ['{"drop": {"table": "orders"}}', "There is no read drop. The reads are entities, blobs and messages."],
    ['{"__proto__": {"table": "orders"}}', "There is no read __proto__. The reads are entities, blobs and messages."],
    ['{"a\\u202eb": {}}', "There is no read a\\u202eb. The reads are entities, blobs and messages."],
    ['{"entities": {"table": "a", "table": "b"}}', "The request names one member twice."],
    ['{"entities": {"table": "a", "top": 5}}', "entities takes no top. It takes table, filter, select and limit."],
    [
      '{"blobs": {"container": "a", "filter": "x"}}',
      "blobs takes no filter. It takes container, prefix, delimiter, include and limit.",
    ],
    ['{"messages": {"queue": "a", "peekonly": false}}', "messages takes no peekonly. It takes queue and limit."],
    ['{"messages": {"queue": "a", "constructor": 1}}', "messages takes no constructor. It takes queue and limit."],
    ['{"entities": {"filter": "x"}}', "entities needs table, a name as a text."],
    ['{"entities": {"table": 7}}', "table is a text."],
    ['{"entities": {"table": ""}}', "table is a text."],
    ['{"entities": {"table": "a", "select": "b"}}', "select is a list of texts."],
    ['{"entities": {"table": "a", "select": []}}', "select is a list of texts."],
    ['{"blobs": {"container": "a", "include": [1]}}', "include is a list of texts."],
    ...["0", "-1", "1.5", '"5"', "1e400", "null"].map((limit) => [
      `{"entities": {"table": "a", "limit": ${limit}}}`,
      "limit is a whole number from 1.",
    ]),
    [
      '{"messages": {"queue": "a", "limit": 33}}',
      "A queue shows at most 32 messages at once. Set limit to 32 or less.",
    ],
    [
      '{"blobs": {"container": "a", "include": ["copy"]}}',
      "include takes snapshots, versions, deleted, metadata and uncommittedblobs.",
    ],
    ['{"entities": {"table": "a", "select": ["b", "*"]}}', "Leave select out to read every property."],
    [
      '{"entities": {"table": "a", "select": ["b,c"]}}',
      "select holds the names of properties, each of 1 to 255 characters and without a comma.",
    ],
  ])("%s", (text, sentence) => {
    expect(refusal(text!)).toBe(sentence!);
  });

  test("longer than 64 KiB is not read", () => {
    const text = (length: number) => {
      const empty = '{"entities": {"table": "a", "filter": ""}}';
      return empty.replace('""', `"${"x".repeat(length - empty.length)}"`);
    };
    expect(readRequest(text(65_536))).toMatchObject({ read: "entities" });
    expect(refusal(text(65_537))).toBe("The text is longer than 64 KiB, the most the editor sends.");
  });
});
