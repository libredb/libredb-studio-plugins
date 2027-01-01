/** A look at a queue of ActiveMQ Classic, and at one message by its id. */
import { describe, expect, test } from "bun:test";
import { missing, ok, refused, type Replies, type Reply } from "../helpers/fake-bridge";
import type { ReadRequest } from "../helpers/request-reader";
import { refusalOf } from "../helpers/served";
import { session } from "../helpers/session";

const message = (id: number, more: object = {}) => ({ JMSMessageID: `ID:${id}`, Text: `text ${id}`, ...more });
const many = (count: number) => Array.from({ length: count }, (_, at) => message(at + 1));

interface Queue {
  readonly size?: number;
  readonly bound?: number;
  readonly name?: string;
  /** How many messages are over by the first and by the second reading. */
  readonly expired?: readonly [number, number];
}

/** A broker with one queue, which cuts its answer at the number it is asked for. */
function holding(
  messages: readonly object[],
  { size = messages.length, bound = 400, name = "orders", expired = [0, 0] }: Queue = {},
): Replies {
  let reading = 0;
  const browse = ({ body }: ReadRequest): Reply =>
    ok(messages.slice(0, (body.config as { maxCollectionSize: number }).maxCollectionSize));
  return {
    figures: () => ok({ Name: name, QueueSize: size, ExpiredCount: expired[reading++ % 2] }),
    browseBound:
      bound === 0
        ? refused(404, "javax.management.AttributeNotFoundException", "No such attribute: MaxBrowsePageSize")
        : ok({ MaxBrowsePageSize: bound }),
    browse,
    browseWhere: browse,
  };
}
const looking = (replies: Replies) => session("activemq", { replies });
const warningsOf = async (line: string, ...queue: Parameters<typeof holding>) =>
  (await (await looking(holding(...queue))).run(line)).warnings;

test("one request with the figures on both sides of the look", async () => {
  const { server, run } = await looking(holding(many(3)));
  const { rows, warnings } = await run("browse orders limit 5");
  expect(server.asked()).toEqual(["figures+browseBound+browse+figures"]);
  expect(server.requests[0]?.reads[2]?.body.config).toEqual({ maxCollectionSize: 6 });
  expect(rows.map(({ position, id, body }) => [position, id, body])).toEqual(
    [1, 2, 3].map((at) => [at, `ID:${at}`, `text ${at}`]),
  );
  expect(warnings).toEqual([]);
});

describe("more than is shown", () => {
  test("without a filter says how many there are and what shows them", async () => {
    expect(await warningsOf("browse orders limit 50", many(51), { size: 1_234 })).toEqual([
      "The first 50 of 1,234 messages are shown. Raise limit to see more, up to 400.",
    ]);
    const no = "ActiveMQ Classic shows a browser no more; pick messages with where.";
    expect(await warningsOf("browse orders limit 400", many(400), { size: 1_000 })).toEqual([
      `The first 400 of 1,000 messages are shown. ${no}`,
    ]);
    expect(await warningsOf("browse orders limit 100", many(100), { size: 1_000, bound: 100 })).toEqual([
      `The first 100 of 1,000 messages are shown. ${no}`,
    ]);
  });
  test("than the broker itself showed", async () => {
    expect(await warningsOf("browse orders limit 400", many(200), { size: 1_000 })).toEqual([
      "The queue counts 1,000 messages and the broker showed 200 of them.",
    ]);
  });
  test("with a filter says that more match, and how far the broker looked", async () => {
    expect(await warningsOf("browse orders limit 2 where n > 0", many(3), { size: 3 })).toEqual([
      "The first 2 messages that match are shown, and more match.",
    ]);
    expect(await warningsOf("browse orders where n = 999", [], { size: 1_000 })).toEqual([
      "ActiveMQ Classic looked at the first 400 of 1,000 messages alone. One further behind is not found.",
    ]);
    expect(await warningsOf("browse orders where n = 999", [], { size: 1_000, bound: 0 })).toEqual([
      "ActiveMQ Classic looks at the first messages of a queue alone, 400 unless its policy says otherwise, and this queue holds 1,000.",
    ]);
    expect(await warningsOf("browse orders where n = 999", [], { size: 400 })).toEqual([]);
  });
});

test("messages whose time was over are counted, and the figures behind the look are the ones compared", async () => {
  expect(await warningsOf("browse orders", many(3), { size: 3, expired: [5, 8] })).toEqual([
    "While this ran, the broker took 3 messages out of the queue, since their time was over. A browse makes it look.",
  ]);
  expect((await warningsOf("browse orders", many(1), { size: 1, expired: [0, 1] }))[0]).toContain(
    "took 1 message out of the queue, since its time was over",
  );
});

test("a queue that is not there, and one that is kept under another's name", async () => {
  const gone = await looking({ figures: missing, browseBound: missing, browse: missing });
  expect(await refusalOf(gone.execute("browse orders"))).toEqual({
    kind: "query",
    message: "There is no queue orders. Names count capital letters; queues lists them.",
  });
  const shared = await looking({ ...holding([], { name: "a_b" }), message: ok(message(1)) });
  for (const line of ['browse "a:b"', 'message "a:b" ID:1']) {
    expect(await refusalOf(shared.execute(line))).toEqual({
      kind: "query",
      message: "The broker keeps this queue, a:b, and a_b under one name, so only a_b can be looked at here.",
    });
  }
});

describe("a body", () => {
  test("is the member the broker writes", async () => {
    const plain = { Text: undefined };
    const { run } = await looking(
      holding([
        message(1, { Text: "" }),
        message(2, { ...plain, ContentMap: "{id=1}" }),
        message(3, { ...plain, BodyPreview: [97, -61], BodyLength: 9 }),
        message(4, { ...plain, BodyPreview: [0], BodyLength: 1 }),
        message(5, plain),
      ]),
    );
    const { rows, warnings } = await run("browse orders");
    expect(rows.map(({ type, body, body_form: form, body_bytes: bytes }) => [type, body, form, bytes])).toEqual([
      ["text", "", "text", undefined],
      ["map", "{id=1}", "map", undefined],
      ["bytes", "a", "bytes as text", 9],
      ["bytes", "0x00", "bytes", 1],
      [undefined, undefined, "not shown by the broker", undefined],
    ]);
    expect(warnings).toEqual([
      "1 byte message is shown by its first bytes alone; message <queue> <id> shows up to 255.",
    ]);
  });

  test("bytes cut in the middle of a sign are still a text", async () => {
    const bytes = [...Buffer.from("x\ud83d\ude00")].map((each) => (each > 127 ? each - 256 : each));
    for (const length of [2, 3, 4]) {
      const { run } = await looking(
        holding([message(1, { Text: null, BodyPreview: bytes.slice(0, length), BodyLength: 5 })]),
      );
      expect((await run("browse orders")).rows[0]).toMatchObject({ body: "x", body_form: "bytes as text" });
    }
  });
});

test("a time is shown in UTC, and one that is none is left out", async () => {
  const { run } = await looking(
    holding([
      message(1, { JMSTimestamp: "2027-01-01T22:00:00+09:00", JMSExpiration: 0, JMSCorrelationID: null }),
      message(2, {
        JMSTimestamp: "2027-01-01T13:00:00.123Z",
        JMSExpiration: 1_798_812_424_255,
        JMSDeliveryMode: "NON-PERSISTENT",
      }),
      message(3, { JMSTimestamp: "1970-01-01T09:00:00+09:00" }),
    ]),
  );
  const { rows } = await run("browse orders");
  expect(rows[0]).toEqual({
    position: 1,
    id: "ID:1",
    time: "2027-01-01T13:00:00.000Z",
    type: "text",
    body: "text 1",
    body_form: "text",
  });
  expect(rows[1]).toMatchObject({
    time: "2027-01-01T13:00:00.123Z",
    expires: "2027-01-01T14:07:04.255Z",
    persistent: false,
  });
  expect(rows[2]).not.toHaveProperty("time");
});

describe("a message by its id", () => {
  test("is one request and one row", async () => {
    const cut = message(7, { Text: null, BodyPreview: [1], BodyLength: 300 });
    const { server, run } = await looking({ ...holding([]), message: ok(cut) });
    const { rows, warnings } = await run("message orders ID:7");
    expect(server.asked()).toEqual(["figures+message"]);
    expect(server.requests[0]?.reads[1]?.body.arguments).toEqual(["ID:7"]);
    expect(rows).toMatchObject([{ position: 1, id: "ID:7", body: "0x01", body_bytes: 300 }]);
    expect(warnings).toEqual(["This byte message is shown by its first bytes alone."]);
  });

  test("that the queue does not hold, or that is none, is told", async () => {
    const number = refused(
      500,
      "java.lang.NumberFormatException",
      'java.lang.NumberFormatException : For input string: "x"',
    );
    for (const [reply, sentence] of [
      [ok(null), "This queue holds no message with this id."],
      [number, "This is no id of a message. Copy it from the column id."],
    ] as const) {
      const { execute } = await looking({ ...holding([]), message: reply });
      expect(await refusalOf(execute("message orders x"))).toEqual({ kind: "query", message: sentence });
    }
  });
});
