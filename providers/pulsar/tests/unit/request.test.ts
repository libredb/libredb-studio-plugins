/** The editor's text: each form it takes, and each refusal, none of which repeats a word of the text. */
import { describe, expect, test } from "bun:test";
import { readRequest } from "../../src/request";

const topic = { tenant: "acme", namespace: "shop", topic: "orders" };
const ORDERS = "acme/shop/orders";
const messages = (members: Record<string, unknown>) => readRequest(JSON.stringify({ messages: members }));
const refusal = (text: string): string => {
  const read = readRequest(text);
  if (!("refusal" in read)) throw new Error(`expected a refusal of ${text}`);
  return read.refusal;
};

describe("a read of messages", () => {
  test("starts at the first one without another word", () => {
    expect(messages({ topic: ORDERS })).toEqual({
      operation: "messages",
      topic,
      partition: undefined,
      mayOpen: false,
      from: { at: "first" },
      limit: undefined,
    });
  });

  test("takes a partition, a start, a limit and the word to open", () => {
    expect(messages({ topic: ORDERS, partition: 99_999, from: "last", limit: 1_000, mayOpen: true })).toMatchObject({
      partition: 99_999,
      from: { at: "last" },
      limit: 1_000,
      mayOpen: true,
    });
    expect(messages({ topic: ORDERS, from: "last" })).toMatchObject({ limit: 50 });
    expect(messages({ topic: ORDERS, from: "first", limit: 10_000 })).toMatchObject({ limit: 10_000 });
  });

  test("starts at an id with every digit of it", () => {
    const large = "9223372036854775807";
    expect(messages({ topic: ORDERS, from: { id: `${large}:${large}` } })).toMatchObject({
      from: { at: "id", id: { ledger: BigInt(large), entry: BigInt(large), batch: undefined } },
    });
    expect(messages({ topic: ORDERS, from: { id: "49:201:12" } })).toMatchObject({
      from: { id: { ledger: BigInt(49), entry: BigInt(201), batch: 12 } },
    });
  });

  test.each([
    ["1970-01-01T00:00:00.001Z", 1],
    ["1970-01-01T00:00:00.000000001Z", 1],
    ["2023-11-14T22:13:20Z", 1_700_000_000_000],
    ["2023-11-14T22:13:20.0001Z", 1_700_000_000_001],
    ["2023-11-14T22:13:20.123Z", 1_700_000_000_123],
    ["2023-11-15T01:13:20.5+03:00", 1_700_000_000_500],
    ["2024-02-29T00:00:00Z", 1_709_164_800_000],
  ])("starts at the first millisecond not before %s", (time, ms) => {
    expect(messages({ topic: ORDERS, from: { time } })).toMatchObject({ from: { at: "time", ms } });
  });
});

test("a read of subscriptions takes a topic, a partition and the word to open", () => {
  expect(readRequest('{"subscriptions": {"topic": "acme/shop/orders", "partition": 0}}')).toEqual({
    operation: "subscriptions",
    topic,
    partition: 0,
    mayOpen: false,
  });
});

describe("a text that is no request is refused", () => {
  const FROM = 'from is "first", "last", {"id"';
  test.each<[string, string]>([
    ["", "The editor takes one JSON object"],
    ["SELECT 1", "The editor takes one JSON object"],
    ["[]", "The editor takes one JSON object"],
    ["{}", "The editor takes one JSON object"],
    ['{"messages": 7}', "The editor takes one JSON object"],
    ['{"messages": {"topic": "a/b/c"}, "subscriptions": {}}', "The editor takes one JSON object"],
    [`${"[".repeat(5_000)}`, "The editor takes one JSON object"],
    ['{"produce": {}}', "The operations are messages and subscriptions."],
    ['{"messages": {"topic": "a/b/c", "topic": "a/b/d"}}', "A member of the request is written twice."],
    ['{"messages": {"topic": "a/b/c", "value": 1}}', "messages takes topic, partition, from, limit and mayOpen."],
    ['{"subscriptions": {"topic": "a/b/c", "from": "last"}}', "subscriptions takes topic, partition and mayOpen."],
    ['{"messages": {}}', "topic is a text such as"],
    ['{"messages": {"topic": 7}}', "topic is a text such as"],
    ['{"messages": {"topic": "orders"}}', "topic is tenant/namespace/topic"],
    ['{"messages": {"topic": "a/b/c", "partition": -1}}', "partition is a whole number"],
    ['{"messages": {"topic": "a/b/c", "partition": 100000}}', "partition is a whole number"],
    ['{"messages": {"topic": "a/b/c", "partition": "0"}}', "partition is a whole number"],
    ['{"messages": {"topic": "a/b/c", "limit": 0}}', "limit is a whole number from 1 to 10,000."],
    ['{"messages": {"topic": "a/b/c", "limit": 10001}}', "limit is a whole number from 1 to 10,000."],
    ['{"messages": {"topic": "a/b/c", "limit": 9007199254740993}}', "limit is a whole number from 1 to 10,000."],
    ['{"messages": {"topic": "a/b/c", "from": "last", "limit": 1001}}', 'With "from": "last", limit is'],
    ['{"messages": {"topic": "a/b/c", "mayOpen": "yes"}}', "mayOpen is true or false."],
    ['{"messages": {"topic": "a/b/c", "from": "end"}}', FROM],
    ['{"messages": {"topic": "a/b/c", "from": {}}}', FROM],
    ['{"messages": {"topic": "a/b/c", "from": {"id": "1:1", "time": "x"}}}', FROM],
    ['{"messages": {"topic": "a/b/c", "from": {"offset": 1}}}', FROM],
    ['{"messages": {"topic": "a/b/c", "from": {"id": 1}}}', "id is a message's id"],
    ['{"messages": {"topic": "a/b/c", "from": {"id": "1"}}}', "id is a message's id"],
    ['{"messages": {"topic": "a/b/c", "from": {"id": "1:-1"}}}', "id is a message's id"],
    ['{"messages": {"topic": "a/b/c", "from": {"id": "9223372036854775808:0"}}}', "id is a message's id"],
    ['{"messages": {"topic": "a/b/c", "from": {"id": "1:1:2147483648"}}}', "id is a message's id"],
    ['{"messages": {"topic": "a/b/c", "from": {"time": 1}}}', "time is a date and a time"],
    ['{"messages": {"topic": "a/b/c", "from": {"time": "2026-02-30T00:00:00Z"}}}', "time is a date and a time"],
    ['{"messages": {"topic": "a/b/c", "from": {"time": "2026-12-01"}}}', "time is a date and a time"],
    ['{"messages": {"topic": "a/b/c", "from": {"time": "2026-12-01T00:00:00"}}}', "time is a date and a time"],
    ['{"messages": {"topic": "a/b/c", "from": {"time": "1970-01-01T00:00:00Z"}}}', "time is a date and a time"],
  ])("%s", (text, sentence) => {
    const said = refusal(text);
    expect(said).toStartWith(sentence);
    expect(said).toEndWith("Nothing was sent.");
  });

  test("longer than 1 MiB", () => {
    expect(refusal(`{"messages": {"topic": "${"é".repeat(600_000)}"}}`)).toBe(
      "The request is longer than 1 MiB. Nothing was sent.",
    );
  });
});

test("no refusal repeats a word of the text, wherever it stands", () => {
  const all = { topic: ORDERS, partition: 0, from: "first", limit: 1, mayOpen: false };
  const texts = [
    "MARKER",
    '"MARKER"',
    '{"MARKER": {}}',
    ...["MARKER", "MARKER/a", "acme/shop/MARKER/x", "topic://MARKER", "non-persistent://MARKER"].map((each) =>
      JSON.stringify({ messages: { ...all, topic: each } }),
    ),
    ...["partition", "from", "limit", "mayOpen", "MARKER"].map((name) =>
      JSON.stringify({ messages: { ...all, [name]: "MARKER" } }),
    ),
    ...["id", "time", "MARKER"].map((name) => JSON.stringify({ messages: { ...all, from: { [name]: "MARKER" } } })),
  ];
  for (const text of texts) expect(refusal(text), text).not.toContain("MARKER");
});
