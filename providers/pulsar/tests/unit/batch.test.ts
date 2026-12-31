/** The messages of a batch: each field that is read, those passed over, and every way a body can be no batch. */
import { describe, expect, test } from "bun:test";
import { type BatchEnd, type BatchMessage, KEY_BYTES, messagesOf } from "../../src/batch";
import { batchOf, bytesField, field, type Single } from "../helpers/batch";

function read(body: Buffer, count: number, { skip = 0, isCut = false } = {}): { all: BatchMessage[]; end: BatchEnd } {
  const messages = messagesOf(body, count, skip, isCut);
  const all: BatchMessage[] = [];
  for (;;) {
    const { value, done } = messages.next();
    if (done === true) return { all, end: value };
    all.push(value);
  }
}

const one = (message: Single): BatchMessage => read(batchOf([message]), 1).all[0] as BatchMessage;

test("each message has its own fields", () => {
  const messages: Single[] = [
    {
      value: "one",
      key: "kş",
      properties: [
        ["ad", "Çiğdem 😀"],
        ["b", ""],
      ],
      eventTime: 1_700_000_000_123,
    },
    { value: null, key: "gone" },
    { value: "" },
    { value: Buffer.from([0, 255]), key: "AP8=", keyIsBase64: true },
  ];
  const { all, end } = read(batchOf(messages), 4);
  expect(end).toBe("whole");
  expect(all.map(({ payload }) => payload?.toString("hex"))).toEqual(["6f6e65", undefined, "", "00ff"]);
  expect(all.map(({ index, key, keyIsBase64, size, eventTime }) => [index, key, keyIsBase64, size, eventTime])).toEqual(
    [
      [0, "kş", false, 3, 1_700_000_000_123],
      [1, "gone", false, 0, 0],
      [2, undefined, false, 0, 0],
      [3, "AP8=", true, 2, 0],
    ],
  );
  expect(all.map(({ properties }) => properties)).toEqual([{ ad: "Çiğdem 😀", b: "" }, {}, {}, {}]);
});

test("fields the package does not read are passed over by their form", () => {
  const more = Buffer.concat([
    field(8, 9_007_199_254_740_992),
    bytesField(7, "order"),
    Buffer.from([13 * 8 + 1, 1, 2, 3, 4, 5, 6, 7, 8]),
    Buffer.from([14 * 8 + 5, 1, 2, 3, 4]),
  ]);
  expect(one({ value: "v", more }).payload?.toString()).toBe("v");
  expect(one({ value: "v", properties: [["__proto__", "x"]] }).properties).toEqual(
    Object.fromEntries([["__proto__", "x"]]),
  );
});

test("the messages before the first wanted one are not built, and none is read behind the count", () => {
  const body = batchOf([{ value: "a" }, { value: "b" }, { value: "c" }]);
  expect(read(body, 3, { skip: 1 }).all.map(({ index }) => index)).toEqual([1, 2]);
  expect(read(body, 2)).toMatchObject({ all: [{ index: 0 }, { index: 1 }], end: "whole" });
  expect(read(body, 3, { skip: 7 })).toEqual({ all: [], end: "whole" });
  expect(read(Buffer.alloc(0), 0)).toEqual({ all: [], end: "whole" });
});

test("a key and properties that are too long are cut and left out", () => {
  const long = one({ key: "k".repeat(KEY_BYTES + 1), properties: [["a", "x".repeat(65_536)]] });
  expect([long.key?.length, long.keyCut, long.properties]).toEqual([KEY_BYTES, true, undefined]);
  expect(one({ key: "k".repeat(KEY_BYTES) }).keyCut).toBe(false);
  // Their bytes are counted together, and up to 64 KiB of them are read.
  const two = (length: number) =>
    one({
      properties: [
        ["a", "x".repeat(32_000)],
        ["b", "x".repeat(length)],
      ],
    }).properties;
  expect(Object.keys(two(32_000) ?? {})).toEqual(["a", "b"]);
  expect(two(33_600)).toBeUndefined();
  const many = (count: number) => Array.from({ length: count }, (_, at) => [String(at), ""] as const);
  expect(Object.keys(one({ properties: many(1_000) }).properties ?? {}).length).toBe(1_000);
  expect(one({ properties: many(1_001) }).properties).toBeUndefined();
});

describe("a body that is no batch", () => {
  const good = batchOf([
    { value: "one", key: "k", properties: [["a", "b"]], eventTime: 5 },
    { value: "two", key: "l" },
  ]);

  test("because it is cut at any byte", () => {
    const first = batchOf([{ value: "one", key: "k", properties: [["a", "b"]], eventTime: 5 }]).length;
    for (let length = 0; length < good.length; length += 1) {
      const { all, end } = read(good.subarray(0, length), 2);
      expect([all.length, end], String(length)).toEqual([length < first ? 0 : 1, "broken"]);
    }
  });

  test("but one of which the rest was not kept shows the message it is cut in", () => {
    const { all, end } = read(good.subarray(0, -1), 2, { isCut: true });
    expect([all.length, end]).toEqual([2, "broken"]);
    expect([all[1]?.payload?.toString(), all[1]?.size]).toEqual(["tw", 3]);
  });

  test.each<[string, Buffer]>([
    ["a length of 4 GiB", Buffer.from([255, 255, 255, 255, 24, 0])],
    [
      "a number of eleven digits",
      Buffer.concat([Buffer.from([0, 0, 0, 12, 24]), Buffer.alloc(10, 0x80), Buffer.alloc(1)]),
    ],
    ["a number without an end", Buffer.concat([Buffer.from([0, 0, 0, 12, 24]), Buffer.alloc(11, 0x80)])],
    ["a form of field that is none", Buffer.from([0, 0, 0, 2, 11, 0])],
    ["no size of the payload", Buffer.from([0, 0, 0, 2, 40, 1])],
    ["a field longer than the metadata", Buffer.from([0, 0, 0, 3, 18, 100, 1])],
    ["eight bytes that are not there", Buffer.from([0, 0, 0, 2, 9, 1])],
    ["a property longer than itself", Buffer.from([0, 0, 0, 6, 24, 0, 10, 2, 10, 9])],
  ])("%s", (_what, body) => {
    expect(read(body, 1)).toEqual({ all: [], end: "broken" });
  });
});

test("fifty of a million empty messages are all that is built", () => {
  const each = batchOf([{ value: "" }]);
  const body = Buffer.alloc(each.length * 1_000_000, each);
  const messages = messagesOf(body, 1_000_000, 999_900, false);
  for (let index = 999_900; index < 999_950; index += 1) {
    expect((messages.next().value as BatchMessage).index).toBe(index);
  }
});
