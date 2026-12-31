/** One stored entry as rows: each kind of message, what its state says, and what is left out. */
import { describe, expect, test } from "bun:test";
import type { StoredEntry } from "../../src/client";
import { MESSAGE_COLUMNS, PARTITION_COLUMNS, rowsOf, sizeOf, unansweredRow } from "../../src/entry";
import { noticesOf, type Tally } from "../../src/notices";
import { VALUE_BYTES } from "../../src/values";
import { searchFor } from "../../src/withheld";
import { batchOf, type Single } from "../helpers/batch";
import { TOKEN } from "../helpers/credentials";

const search = searchFor([TOKEN]);
const ROOM = { skip: 0, rows: 1_000, weight: 1e9 };

function entry(
  headers: Record<string, string>,
  body: Buffer | string = "",
  more: Partial<StoredEntry> = {},
): StoredEntry {
  return {
    headers: new Map(Object.entries(headers)),
    headersCut: false,
    body: Buffer.from(body),
    bodyCut: false,
    ...more,
  };
}

const batch = (messages: readonly Single[], headers: Record<string, string> = {}, more: Partial<StoredEntry> = {}) =>
  entry({ "num-batch-message": String(messages.length), ...headers }, batchOf(messages), more);

function read(stored: StoredEntry, room = ROOM) {
  const tally: Tally = {};
  const { rows, next, weight } = rowsOf(stored, { id: "6:0", partition: undefined, search }, room, tally);
  const records = rows.map((row) => Object.fromEntries(MESSAGE_COLUMNS.map((name, at) => [name, row[at]])));
  return { rows: records, next, weight, tally, one: records[0] as Record<string, unknown> };
}

test("a message by itself has what its headers say", () => {
  const headers = {
    "publish-time": "2026-12-29T14:47:17.238Z",
    "event-time": "2023-11-14T22:13:20Z",
    "partition-key": "k0",
    "partition-key-b64-encoded": "false",
    property: '{"n":"0"}',
    "producer-name": "seeder",
    "sequence-id": "9223372036854775807",
    "is-encrypted": "false",
  };
  const { rows, tally } = read(entry(headers, "hello"));
  expect(rows).toEqual([
    {
      id: "6:0",
      published: "2026-12-29T14:47:17.238Z",
      key: "k0",
      key_encoding: "utf8",
      value: "hello",
      encoding: "utf8",
      size: 5,
      properties: { n: "0" },
      event_time: "2023-11-14T22:13:20Z",
      producer: "seeder",
      sequence: "9223372036854775807",
      state: null,
    },
  ]);
  expect(tally).toEqual({});
});

test("a message without a header lacks that cell alone, and a header of another form is not shown", () => {
  expect(read(entry({})).one).toMatchObject({
    id: "6:0",
    key: null,
    key_encoding: null,
    value: "",
    size: 0,
    state: null,
  });
  const odd = { "publish-time": "MARKER", "event-time": "MARKER", "sequence-id": "MARKER" };
  expect(JSON.stringify(read(entry(odd)).rows)).not.toContain("MARKER");
});

test("a null value is null, an empty one is empty, and a key of bytes is told", () => {
  expect(read(entry({ "null-value": "true" })).one).toMatchObject({ value: null, encoding: null, size: 0 });
  expect(read(entry({}, "")).one).toMatchObject({ value: "", encoding: null, size: 0 });
  expect(read(entry({ "partition-key": "AP8=", "partition-key-b64-encoded": "true" })).one).toMatchObject({
    key: "AP8=",
    key_encoding: "base64",
  });
  expect(read(entry({ "partition-key": "" })).one).toMatchObject({ key: "", key_encoding: "utf8" });
});

describe("the state", () => {
  test.each<[Record<string, string>, string]>([
    [{ "is-encrypted": "true" }, "encrypted"],
    [
      { "chunk-id": "0", "num-chunks-from-msg": "4", "total-chunk-msg-size": "350000" },
      "chunk 1 of 4, 350000 bytes in all",
    ],
    [{ "txn-uncommitted": "true" }, "transaction open"],
    [{ "txn-aborted": "true", "is-encrypted": "true" }, "encrypted, transaction aborted"],
    [{ "chunk-id": "0", "num-chunks-from-msg": "MARKER" }, "chunk 1 of ?, ? bytes in all"],
    [{ "event-time": "+10000-01-01T00:00:00Z" }, "event time not readable"],
  ])("of %j", (headers, state) => {
    expect(read(entry(headers)).one.state).toBe(state);
  });

  test("of a message without an answer stands in a row with its place", () => {
    const row = unansweredRow({ id: "6:3", partition: 2 });
    expect(row).toHaveLength(PARTITION_COLUMNS.length);
    expect([row[0], row[1], row.at(-1)]).toEqual(["6:3", 2, "not answered by the server"]);
    expect(row.slice(2, -1).every((cell) => cell === null)).toBe(true);
    expect(unansweredRow({ id: "6:3", partition: undefined })).toHaveLength(MESSAGE_COLUMNS.length);
  });
});

describe("the headers of a message by itself", () => {
  const long = "x".repeat(1_024);

  test("cut a key, which its state says, and leave out properties", () => {
    const { one, tally } = read(entry({ "partition-key": long, property: long }, "v", { headersCut: true }));
    expect(one).toMatchObject({
      key: long,
      properties: null,
      state: "key cut at 1,024 characters, properties too long to read",
    });
    expect(tally).toEqual({ "properties-cut": 1, "key-cut": 1 });
  });

  test("of exactly the length that is kept are whole where nothing was cut", () => {
    const property = `{"a":"${"x".repeat(1_016)}"}`;
    const { one, tally } = read(entry({ "partition-key": long, property }));
    expect([one.state, one.key, tally]).toEqual([null, long, {}]);
    expect(one.properties).toEqual({ a: "x".repeat(1_016) });
    // A header that is cut says nothing of a shorter one.
    expect(read(entry({ "partition-key": "k", property }, "", { headersCut: true })).one).toMatchObject({
      key: "k",
      state: "properties too long to read",
    });
  });

  test("tell that a space may have been another character, where there is one", () => {
    expect(read(entry({ "partition-key": "a b" })).tally).toEqual({ spaces: 1 });
    expect(read(entry({ property: '{"a":"é ?"}' })).tally).toEqual({ spaces: 1 });
    expect(read(entry({ property: "{}" })).one.properties).toBeNull();
  });

  test.each(["MARKER", "[]", '{"a":7}', `{"a":${"[".repeat(100)}`])("hold no properties in %s", (property) => {
    const { one, rows } = read(entry({ property }, "v"));
    expect(one).toMatchObject({ value: "v", properties: null, state: "properties not readable" });
    expect(JSON.stringify(rows)).not.toContain("MARKER");
  });
});

describe("a batch", () => {
  test("is a row for each of its messages", () => {
    const messages: Single[] = [
      { value: "one", key: "kş b", properties: [["ad", "ş"]], eventTime: 1_700_000_000_123 },
      { value: null, key: "AP8=", keyIsBase64: true },
    ];
    const headers = { "publish-time": "2026-12-29T14:47:17Z", "producer-name": "p", "sequence-id": "4" };
    const { rows, next, tally } = read(batch(messages, headers));
    expect(rows).toMatchObject([
      { id: "6:0:0", key: "kş b", value: "one", properties: { ad: "ş" }, event_time: "2023-11-14T22:13:20.123Z" },
      { id: "6:0:1", key: "AP8=", key_encoding: "base64", value: null, properties: null, event_time: null },
    ]);
    for (const row of rows) {
      expect(row).toMatchObject({ published: "2026-12-29T14:47:17Z", producer: "p", sequence: null, state: null });
    }
    expect([next, tally]).toEqual([undefined, {}]);
  });

  test("ends with the room there is, and goes on from there", () => {
    const stored = batch(Array.from({ length: 5 }, (_, at) => ({ value: `m${at}` })));
    const first = read(stored, { ...ROOM, rows: 2 });
    expect([first.rows.map(({ value }) => value), first.next]).toEqual([["m0", "m1"], 2]);
    const second = read(stored, { ...ROOM, skip: 2, weight: 1 });
    expect([second.rows.map(({ value }) => value), second.next]).toEqual([["m2"], 3]);
    expect(read(stored, { ...ROOM, skip: 3, rows: 2 }).next).toBeUndefined();
    expect(read(stored, { ...ROOM, skip: 9 })).toMatchObject({ rows: [], next: undefined });
  });

  test("tells of an event time that has no form, and of none where there is none", () => {
    const { rows } = read(batch([{ eventTime: 253_402_300_800_000 }, { eventTime: 253_402_300_799_999 }, {}]));
    expect(rows.map(({ event_time: time, state }) => [time, state])).toEqual([
      [null, "event time not readable"],
      ["9999-12-31T23:59:59.999Z", null],
      [null, null],
    ]);
  });

  test("that is encrypted is one row, since its parts cannot be told apart", () => {
    const stored = entry({ "num-batch-message": "5", "is-encrypted": "true" }, Buffer.from([1, 2, 255]));
    expect(sizeOf(stored.headers)).toBe(1);
    expect(read(stored).rows).toMatchObject([{ id: "6:0", encoding: "base64", size: 3, state: "encrypted" }]);
    expect(read(stored, { ...ROOM, skip: 1 }).rows).toEqual([]);
  });

  test("that breaks off keeps the rows before, and says so", () => {
    const whole = batch([{ value: "one" }, { value: "two" }]);
    const { rows, tally, next } = read({ ...whole, body: whole.body.subarray(0, -1) });
    expect([rows.map(({ value }) => value), tally, next]).toEqual([["one"], { broken: 1 }, undefined]);
    const cut = read({ ...whole, body: whole.body.subarray(0, -1), bodyCut: true });
    expect(cut.rows[1]).toMatchObject({ value: "tw", size: 3 });
    expect(cut.tally).toEqual({ broken: 1, cut: 1 });
  });

  test("tells of a key and of properties that are too long", () => {
    const { one, tally } = read(batch([{ key: "k".repeat(70_000), properties: [["a", "x".repeat(70_000)]] }]));
    expect(one).toMatchObject({ state: "key cut at 64 KiB, properties too long to read", properties: null });
    expect(tally).toEqual({ "properties-cut": 1, "key-cut": 1 });
  });
});

test("a marker is no message", () => {
  const marker = entry({ "marker-type": "21", "num-batch-message": "1" }, "x");
  expect(sizeOf(marker.headers)).toBe(0);
  expect(read(marker)).toMatchObject({ rows: [], next: undefined });
});

test("how many messages an entry is stands in its headers", () => {
  expect(sizeOf(new Map())).toBe(1);
  expect(sizeOf(new Map([["num-batch-message", "100"]]))).toBe(100);
  expect(sizeOf(new Map([["num-batch-message", "-3"]]))).toBe(0);
  expect(sizeOf(new Map([["num-batch-message", "MARKER"]]))).toBe(1);
});

test("a long value is cut in its cell, and its size is the whole", () => {
  const long = read(entry({}, "a".repeat(VALUE_BYTES + 1)));
  expect([(long.one.value as string).length, long.one.size, long.tally]).toEqual([
    VALUE_BYTES,
    VALUE_BYTES + 1,
    { cut: 1 },
  ]);
  const kept = { bodyCut: true };
  expect(read(entry({ "uncompressed-size": "9000000" }, "abc", kept)).one.size).toBe(9_000_000);
  expect(read(entry({}, "abc", kept)).tally).toEqual({ cut: 1 });
});

describe("a message that holds the connection's sign-in", () => {
  const STATE = "withheld: holds the sign-in of this connection";
  const boundary = `${"a".repeat(VALUE_BYTES - 5)}${TOKEN}`;
  test.each<[string, StoredEntry]>([
    ["in its value", entry({}, `x ${TOKEN} y`)],
    ["in its value, among bytes", entry({}, Buffer.concat([Buffer.from([0, 255]), Buffer.from(TOKEN)]))],
    ["where the cell ends", entry({}, boundary)],
    ["in its key", entry({ "partition-key": TOKEN })],
    [
      "in a key that is cut inside it",
      entry({ "partition-key": `${"k".repeat(1_000)}${TOKEN.slice(0, 24)}` }, "", { headersCut: true }),
    ],
    ["in a property", entry({ property: JSON.stringify({ a: TOKEN }) })],
    ["in the name of a property", entry({ property: JSON.stringify({ [TOKEN]: "a" }) })],
    ["in the name of its producer", entry({ "producer-name": TOKEN })],
    ["in a batch", batch([{ value: TOKEN }])],
    ["in the key of a batch", batch([{ key: TOKEN }])],
  ])("is shown without it: %s", (_what, stored) => {
    const { rows, one, tally } = read(stored);
    expect(one.state as string).toEndWith(STATE);
    expect(one).toMatchObject({
      key: null,
      key_encoding: null,
      value: null,
      encoding: null,
      properties: null,
      producer: null,
    });
    expect(JSON.stringify(rows)).not.toContain(TOKEN.slice(0, 5));
    expect(tally.cut).toBeUndefined();
  });
});

test("the row of a partition has its number behind the id", () => {
  const { rows } = rowsOf(entry({}, "v"), { id: "6:0", partition: 3, search }, ROOM, {});
  expect(rows[0]?.slice(0, 2)).toEqual(["6:0", 3]);
  expect(rows[0]).toHaveLength(PARTITION_COLUMNS.length);
});

test("the notices count what they tell, once and then what came after", () => {
  expect(noticesOf({ cut: 1, broken: 1, unanswered: 1, "key-cut": 1, "properties-cut": 1 })).toEqual([
    "1 value was cut at 256 KiB; size is the whole.",
    "The server did not answer for 1 message, and it is shown without its content.",
    "1 batch could not be read to its end, and the messages behind that place are not shown.",
    "The properties of 1 message are too long to be read and are left out.",
    "The key of 1 message is longer than is read, 1,024 characters or 64 KiB in a batch, and is cut.",
  ]);
  expect(noticesOf({ cut: 1_500, gone: 3, unanswered: 2, broken: 2 }, { cut: 500, gone: 1 })).toEqual([
    "1,000 more values were cut at 256 KiB; size is the whole.",
    "The server did not answer for 2 messages, and they are shown without their content.",
    "2 batches could not be read to their end, and the messages behind that place are not shown.",
  ]);
  expect(noticesOf({})).toEqual([]);
});
