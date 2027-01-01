/** A look at a queue of Artemis: what is asked, what each message becomes, and the words beside them. */
import { describe, expect, test } from "bun:test";
import { PASSWORD } from "../helpers/credentials";
import { list, missing, ok, refused, type Replies, type Reply } from "../helpers/fake-bridge";
import type { ReadRequest } from "../helpers/request-reader";
import { refusalOf } from "../helpers/served";
import { session } from "../helpers/session";

const QUEUE = { name: "orders", address: "orders", routingType: "ANYCAST" };
const figures = (MessageCount: number, DeliveringCount = 0, ScheduledCount = 0) =>
  ok({ Name: "orders", MessageCount, DeliveringCount, ScheduledCount });
const message = (id: number, more: object = {}) => ({ messageID: id, type: 3, text: `text ${id}`, ...more });
const NOT_A_NUMBER = refused(
  400,
  "java.lang.NumberFormatException",
  'java.lang.NumberFormatException : Character N is neither a decimal digit number, decimal point, nor "e" notation exponential mark.',
);

/** A queue of these messages, of which one without a text cannot be written. */
function holding(messages: readonly (object | undefined)[]): Replies {
  const browse = ({ body }: ReadRequest): Reply => {
    const [page, size] = body.arguments as [number, number];
    const found = messages.slice((page - 1) * size, page * size);
    return found.includes(undefined) ? NOT_A_NUMBER : ok(found);
  };
  return { queueNamed: list([QUEUE]), figures: figures(messages.length), browse, browseWhere: browse };
}
const looking = (replies: Replies) => session("artemis", { replies });
const many = (count: number) => Array.from({ length: count }, (_, at) => message(at + 1));

test("two requests: the queue by its name, then its figures with the look", async () => {
  const { server, run } = await looking(holding(many(3)));
  const { rows, warnings } = await run("browse orders limit 5 where n = 1");
  expect(server.asked()).toEqual(["queueNamed", "figures+browseWhere"]);
  expect(rows.map(({ position, id, body }) => [position, id, body])).toEqual(
    [1, 2, 3].map((at) => [at, String(at), `text ${at}`]),
  );
  expect(warnings).toEqual([]);
  expect(server.requests[1]?.reads[1]?.body.arguments).toEqual([1, 6, "n = 1"]);
});

test("a queue is asked for at the address and with the routing it has", async () => {
  const replies = {
    ...holding([]),
    queueNamed: list([{ ...QUEUE, name: "sub", address: 'a "b"*', routingType: "MULTICAST" }]),
  };
  const { server, run } = await looking(replies);
  await run("browse sub");
  const parts = server.requests[1]?.reads[1]?.mbean.parts;
  expect(["address", "routing-type", "queue"].map((part) => parts?.get(part)?.value)).toEqual([
    'a "b"*',
    "multicast",
    "sub",
  ]);
});

describe("a queue that is not there", () => {
  const said = { kind: "query", message: "There is no queue orders. Names count capital letters; queues lists them." };
  test("is told before a look", async () => {
    const { server, execute } = await looking({ queueNamed: list([{ ...QUEUE, name: "Orders" }]) });
    expect(await refusalOf(execute("browse orders"))).toEqual(said);
    expect(server.asked()).toEqual(["queueNamed"]);
  });
  test("or that is gone by then", async () => {
    const { execute } = await looking({ ...holding([]), figures: missing, browse: missing });
    expect(await refusalOf(execute("browse orders"))).toEqual(said);
  });
});

test("an answer about a queue that is none of the broker's ends the run", async () => {
  for (const entry of [{ name: "orders" }, { ...QUEUE, routingType: "ELSEWHERE" }, { ...QUEUE, address: 5 }]) {
    const { execute } = await looking({ ...holding([]), queueNamed: list([entry]) });
    expect((await refusalOf(execute("browse orders"))).message).toBe("The answer is not one of the broker's bridge.");
  }
});

describe("more than is shown", () => {
  test("without a filter says how many there are", async () => {
    const { run } = await looking({ ...holding(many(6)), figures: figures(1_234) });
    expect((await run("browse orders limit 5")).warnings).toEqual([
      "The first 5 of 1,234 messages are shown. Raise limit to see more, up to 1,000.",
    ]);
    expect((await run("browse orders limit 1")).warnings[0]).toStartWith("The first of 1,234 messages is shown.");
    expect((await run("browse orders limit 6")).warnings).toEqual([]);
  });
  test("at the most there is, names the filter", async () => {
    const { run } = await looking(holding(many(1_001)));
    const { rows, warnings } = await run("browse orders limit 1000");
    expect(rows).toHaveLength(1_000);
    expect(warnings).toEqual(["The first 1,000 of 1,001 messages are shown. Pick messages with where."]);
  });
  test("with a filter says that more match", async () => {
    const { run } = await looking(holding(many(6)));
    expect((await run("browse orders limit 5 where n > 0")).warnings).toEqual([
      "The first 5 messages that match are shown, and more match.",
    ]);
  });
});

test("what the broker leaves out of a look is counted", async () => {
  const warningsOf = async (delivering: number, scheduled: number) => {
    const { run } = await looking({ ...holding(many(1)), figures: figures(9, delivering, scheduled) });
    return (await run("browse orders")).warnings;
  };
  expect(await warningsOf(3, 1)).toEqual([
    "3 messages are out for delivery and 1 is scheduled for later; Artemis does not show them.",
  ]);
  expect(await warningsOf(1, 0)).toEqual(["1 message is out for delivery; Artemis does not show it."]);
  expect(await warningsOf(0, 2)).toEqual(["2 messages are scheduled for later; Artemis does not show them."]);
});

describe("a message the broker did not write", () => {
  test("is a row of its position alone, and the others are shown", async () => {
    const { server, run } = await looking(holding([message(1), undefined, message(3)]));
    const { rows, warnings } = await run("browse orders limit 5");
    expect(server.asked()).toEqual(["queueNamed", "figures+browse", Array(6).fill("browse").join("+")]);
    expect(rows.map(({ position, id }) => [position, id])).toEqual([
      [1, "1"],
      [2, undefined],
      [3, "3"],
    ]);
    expect(rows[1]).toEqual({ position: 2, body_form: "not shown by the broker" });
    expect(warnings).toEqual([
      "The broker did not write message 2, one of whose properties is not a number, so its position alone is shown.",
    ]);
  });

  test("with a filter the same filter goes with every look", async () => {
    const { server, run } = await looking(holding([undefined]));
    await run("browse orders limit 2 where n = 1");
    expect(server.requests[2]?.reads.map(({ body }) => body.arguments)).toEqual(
      [1, 2, 3].map((page) => [page, 1, "n = 1"]),
    );
  });

  test("a queue of nothing else, and a limit above 200", async () => {
    const { server, run } = await looking(holding(Array.from({ length: 300 }, () => undefined)));
    const { rows, warnings } = await run("browse orders limit 500");
    expect(server.requests[2]?.reads).toHaveLength(201);
    expect(rows).toHaveLength(200);
    expect(warnings).toEqual([
      "The first 200 are shown.",
      "The broker did not write messages 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 and 190 more, one of whose properties is not a number, so their positions alone are shown.",
    ]);
  });

  test("another failure among the looks ends the run", async () => {
    const replies = holding([undefined, message(2)]);
    const { execute } = await looking({
      ...replies,
      browse: (read) =>
        (read.body.arguments as number[])[1] === 1 ? refused(500, "x", "the store is gone") : NOT_A_NUMBER,
    });
    expect((await refusalOf(execute("browse orders"))).message).toContain("the store is gone");
  });
});

describe("a body", () => {
  test("a text the broker cut stays as it came, with a word about it", async () => {
    const { run } = await looking(
      holding([message(1, { text: "abc, + 744 more" }), message(2, { text: "milk, + 3 more, " })]),
    );
    const { rows, warnings } = await run("browse orders");
    expect(rows[0]?.body).toBe("abc, + 744 more");
    expect(warnings).toEqual([
      "Artemis shows at most 256 characters of a text, unless management-message-attribute-size-limit says otherwise. 1 text here ends with the number of characters that are missing.",
    ]);
  });

  test("bytes that are as many as the broker shows may go on, which is told", async () => {
    const bytes = (type: number, length: number, more: object = {}) =>
      message(length, { type, text: null, BodyPreview: Array(length).fill(1), ...more });
    const warningsOf = async (...messages: readonly object[]) =>
      (await (await looking(holding(messages))).run("browse orders")).warnings;
    const told = (count: string) =>
      `Artemis shows at most 256 bytes of a body that is no text, unless management-message-attribute-size-limit says otherwise. ${count} that long and may go on.`;
    expect(await warningsOf(bytes(4, 255), bytes(5, 12))).toEqual([]);
    expect(await warningsOf(bytes(4, 256), bytes(4, 255))).toEqual([told("1 body here is")]);
    expect(await warningsOf(bytes(4, 256), bytes(5, 256), bytes(2, 1_000))).toEqual([told("3 bodies here are")]);
    expect(await warningsOf(bytes(4, 256, { largeMessage: true }))).toEqual([
      "1 message is large, and Artemis does not show its body.",
    ]);
  });

  test("a large message has its size and no body", async () => {
    const large = {
      largeMessage: true,
      text: "[large message], + 5 more",
      LongProperties: { _AMQ_LARGE_SIZE: 307_200, own: 1 },
    };
    const { run } = await looking(holding([message(1, large)]));
    const { rows, warnings } = await run("browse orders");
    expect(rows[0]).toMatchObject({
      body_form: "large, not shown by the broker",
      body_bytes: 307_200,
      properties: '{"own":1}',
    });
    expect(rows[0]).not.toHaveProperty("body");
    expect(warnings).toEqual(["1 message is large, and Artemis does not show its body."]);
  });

  test("bytes are a text where they are one, and the broker's own encoding is said to be that", async () => {
    const preview = (type: number, BodyPreview: unknown) => message(type, { type, text: null, BodyPreview });
    const { run } = await looking(
      holding([preview(4, [97, -61, -68]), preview(4, [0, -1]), preview(5, [97]), preview(0, []), preview(9, [97])]),
    );
    expect((await run("browse orders")).rows.map(({ type, body, body_form: form }) => [type, body, form])).toEqual([
      ["bytes", "a\u00fc", "bytes as text"],
      ["bytes", "0x00ff", "bytes"],
      ["map", "0x61", "bytes, as the broker holds them"],
      ["message", undefined, undefined],
      [9, "a", "bytes as text"],
    ]);
  });
});

test("an answer that is no list of messages ends the run", async () => {
  for (const value of [
    null,
    {},
    "x",
    [1],
    [[]],
    [{}],
    [{ messageID: null }],
    [message(1, { StringProperties: [] })],
    [message(1, { type: 4, text: null, BodyPreview: [300] })],
  ]) {
    const { execute } = await looking({ ...holding([]), browse: ok(value) });
    expect((await refusalOf(execute("browse orders"))).message).toBe("The answer is not one of the broker's bridge.");
  }
});

test("a message that holds the password of the connection is not shown", async () => {
  const { execute } = await looking(holding([message(1, { text: `login ${PASSWORD}` })]));
  expect((await refusalOf(execute("browse orders"))).message).toBe(
    "The answer repeats the password this connection signs in with, so it is not shown.",
  );
});
