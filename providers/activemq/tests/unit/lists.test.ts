/** The lists of the editor and the tree, of both products. */
import { describe, expect, test } from "bun:test";
import { beans, list, missing, notAuthorized, ok, refused, type Replies } from "../helpers/fake-bridge";
import { refusalOf } from "../helpers/served";
import { session } from "../helpers/session";

const artemis = (replies: Replies) => session("artemis", { replies });
const classic = (replies: Replies) => session("activemq", { replies });
const queue = (name: string, more: object = {}) => ({ name, address: name, routingType: "ANYCAST", ...more });

describe("a list of Artemis", () => {
  test("has its figures as numbers and its words as they are, in the order of the names", async () => {
    const entries = [
      queue("b", {
        messageCount: "9007199254740993",
        consumerCount: "-1",
        durable: "true",
        paused: "false",
        filter: "",
      }),
      queue("a", { messageCount: "12", filter: "n > 1", temporary: "maybe" }),
    ];
    const { rows, warnings } = await (await artemis({ queues: list(entries) })).run("queues");
    expect(rows).toEqual([
      { name: "a", address: "a", routing_type: "ANYCAST", messages: 12, temporary: "maybe", filter: "n > 1" },
      {
        name: "b",
        address: "b",
        routing_type: "ANYCAST",
        messages: "9007199254740993",
        consumers: -1,
        durable: true,
        paused: false,
      },
    ]);
    expect(warnings).toEqual([]);
  });

  test("names the address's routing types and a consumer's last delivery", async () => {
    const { run } = await artemis({
      addresses: list([{ name: "a", routingTypes: '["ANYCAST","MULTICAST"]' }]),
      consumers: list([
        { queue: "a", lastDeliveredTime: 1_798_812_424_255 },
        { queue: "b", lastDeliveredTime: 0 },
      ]),
    });
    expect((await run("addresses")).rows).toEqual([{ name: "a", routing_types: "ANYCAST, MULTICAST" }]);
    expect((await run("consumers")).rows).toEqual([
      { queue: "a", last_delivered: "2027-01-01T14:07:04.255Z" },
      { queue: "b" },
    ]);
  });

  test("is cut with a word about it", async () => {
    const entries = Array.from({ length: 1_001 }, (_, at) => ({ queue: `q${at}` }));
    const { server, run } = await artemis({ consumers: list(entries, 2_500), consumersOf: list([]) });
    const { rows, warnings } = await run("consumers");
    expect(rows).toHaveLength(1_000);
    expect(warnings).toEqual(["The first 1,000 of 2,500 consumers are shown."]);
    expect((await run("consumers orders")).rows).toEqual([]);
    expect(server.requests[1]?.reads[0]?.body.arguments).toEqual([
      '{"field":"queue","operation":"EQUALS","value":"orders"}',
      1,
      1_001,
    ]);
  });

  test("that is none of the broker's ends the run", async () => {
    for (const value of [
      null,
      {},
      "",
      "[]",
      '{"data":5}',
      '{"data":[5]}',
      `{"data":[${"[".repeat(40)}${"]".repeat(40)}]}`,
    ]) {
      const { execute } = await artemis({ queues: ok(value) });
      expect((await refusalOf(execute("queues"))).kind).toBe("connection");
    }
  });

  test("is held to the bounds of an answer although it is a text in one", async () => {
    const { execute } = await artemis({ queues: ok(`{"data":[${"{},".repeat(1_000_000)}{}]}`) });
    expect(await refusalOf(execute("queues"))).toEqual({
      kind: "byte-budget-refusal",
      message: "The answer holds more than 1,000,000 values, the most one request may take.",
    });
  });
});

describe("a list of ActiveMQ Classic", () => {
  test("is the attributes of its MBeans", async () => {
    const entries = [
      { Name: "b", QueueSize: 3, DLQ: true },
      { Name: "a", QueueSize: 0, Paused: false },
    ];
    const { rows } = await (await classic({ queues: beans(entries) })).run("queues");
    expect(rows).toEqual([
      { name: "a", messages: 0, paused: false },
      { name: "b", messages: 3, dead_letter: true },
    ]);
  });

  test.each([
    ["with the exception's name in front", missing],
    [
      "without it",
      refused(404, "javax.management.InstanceNotFoundException", "No MBean with pattern x found for READ request"),
    ],
  ])("is empty where the broker has none, %s", async (_what, reply) => {
    const { run, tree } = await classic({
      queues: reply,
      topics: reply,
      subscriptions: reply,
      consumers: reply,
      connections: reply,
    });
    for (const command of ["queues", "topics", "subscriptions", "consumers", "connections"])
      expect((await run(command)).rows).toEqual([]);
    expect(await tree({ action: "count" })).toEqual({
      counts: { queue: { count: 0 }, topic: { count: 0 }, subscription: { count: 0 } },
    });
  });

  test("leaves out the broker's own topics, and consumers that are no subscription", async () => {
    const { run } = await classic({
      topics: beans([{ Name: "prices" }, { Name: "ActiveMQ.Advisory.Queue" }, { Name: "ActiveMQ.Advisory.Topic" }]),
      subscriptions: beans([
        { ClientId: "c", SubscriptionName: "s", DestinationName: "prices", Active: false },
        { ClientId: "d", SubscriptionName: null },
        { ClientId: "e", SubscriptionName: "" },
      ]),
    });
    const { rows, warnings } = await run("topics");
    expect(rows).toEqual([{ name: "prices" }]);
    expect(warnings).toEqual(["2 topics of the broker's own advisories are left out."]);
    expect((await run("subscriptions")).rows).toEqual([{ client_id: "c", name: "s", topic: "prices", active: false }]);
  });

  test("of the consumers of one queue is picked here, by the whole name", async () => {
    const consumers = beans(["orders", "orders.new"].map((DestinationName) => ({ DestinationName })));
    const { run } = await classic({ consumers });
    expect((await run("consumers orders")).rows).toEqual([{ queue: "orders" }]);
    expect((await run("consumers")).rows).toHaveLength(2);
  });
});

describe("the tree", () => {
  test("has every queue but the broker's own between brokers, and says which is paused", async () => {
    const { server, tree } = await artemis({
      queues: list([queue("b", { paused: "true" }), queue("a\u202e"), queue("$.cluster", { internalQueue: "true" })]),
    });
    expect(await tree({ action: "list", kind: "queue" })).toEqual({
      objects: [
        { path: ["a\u202e"], name: expect.not.stringContaining("\u202e"), kind: "queue" },
        { path: ["b"], name: "b", kind: "queue", status: "paused" },
      ],
    });
    expect(server.asked()).toEqual(["queues"]);
  });

  test("names a subscription by its client and its own name", async () => {
    const { source, tree } = await classic({
      subscriptions: beans([
        { ClientId: "c", SubscriptionName: "s" },
        { ClientId: "a/b", SubscriptionName: "100%" },
      ]),
    });
    expect(await source("subscription", "a%2Fb/100%25")).toEqual({ client_id: "a/b", name: "100%" });
    expect(await tree({ action: "list", kind: "subscription" })).toEqual({
      objects: [
        { path: ["a%2Fb/100%25"], name: "a%2Fb/100%25", kind: "subscription" },
        { path: ["c/s"], name: "c/s", kind: "subscription" },
      ],
    });
  });

  test("shows a long name in part and keeps it whole in the path", async () => {
    const name = "x".repeat(5_000);
    const { tree } = await classic({ queues: beans([{ Name: name }]) });
    const { objects } = (await tree({ action: "list", kind: "queue" })) as {
      objects: { path: string[]; name: string }[];
    };
    expect(objects).toEqual([expect.objectContaining({ path: [name], name: `${"x".repeat(200)}...` })]);
  });

  test("refuses a list it would cut, in the count as well", async () => {
    const { tree } = await classic({ queues: beans(Array.from({ length: 10_001 }, (_, at) => ({ Name: `q${at}` }))) });
    const sentence = "This broker has more than 10,000 queues, more than the tree lists.";
    expect(await refusalOf(tree({ action: "list", kind: "queue" }))).toEqual({
      kind: "byte-budget-refusal",
      message: sentence,
    });
    expect(await tree({ action: "count" })).toMatchObject({
      counts: { queue: { unavailable: sentence }, topic: { count: 0 } },
    });
  });

  test("counts a kind this user may not list as one it cannot tell, and fails for another reason", async () => {
    const { server, tree } = await artemis({ queues: notAuthorized, addresses: list([{ name: "a" }]) });
    expect(await tree({ action: "count" })).toEqual({
      counts: {
        queue: { unavailable: "This user may not list the queues. The role needs it in etc/management.xml." },
        address: { count: 1 },
      },
    });
    server.replies = { ...server.replies, queues: refused(500, "x", "no luck") };
    expect((await refusalOf(tree({ action: "count" }))).message).toContain("no luck");
  });

  test("describes a queue without a request, and a list of them with one", async () => {
    const { server, tree } = await artemis({ queues: list(["c", "a", "b"].map((name) => queue(name))) });
    const { detail } = (await tree({ action: "describe", kind: "queue", path: ["a"] })) as {
      detail: { columns: { name: string }[] };
    };
    expect(detail.columns.map(({ name }) => name).join()).toBe(
      "position,id,time,type,body,body_form,body_bytes,properties,priority,persistent,redelivered,expires,correlation_id,reply_to,jms_type,group_id,user_id,size,protocol",
    );
    expect(server.asked()).toEqual([]);
    const batch = (await tree({ action: "describeMany", kind: "queue", limit: 2 })) as {
      details: { path: string[] }[];
    };
    expect(batch).toMatchObject({ details: [{ path: ["a"] }, { path: ["b"] }], truncated: { limit: 2 } });
    expect(await tree({ action: "containers" })).toEqual({ containers: [] });
  });
});

describe("the source", () => {
  test("of an address is its settings, its queues and its diverts", async () => {
    const { server, source } = await artemis({
      settings: ok('{"maxSizeBytes":9007199254740993,"deadLetterAddress":"DLQ"}'),
      queuesOf: list([queue("q", { durable: "true", filter: "" })]),
      diverts: beans([
        { UniqueName: "d", ForwardingAddress: "b", Filter: null, Exclusive: false, RoutingType: "STRIP" },
      ]),
    });
    expect(await source("address", "a")).toEqual({
      settings: { maxSizeBytes: 9007199254740992, deadLetterAddress: "DLQ" },
      queues: [{ name: "q", routing_type: "ANYCAST", durable: true }],
      diverts: [{ name: "d", forwards_to: "b", exclusive: false, routing_type: "STRIP" }],
    });
    expect(server.asked()).toEqual(["settings+queuesOf+diverts"]);
  });

  test("of an address with very many queues says that there are more", async () => {
    const { source } = await artemis({
      settings: ok("{}"),
      queuesOf: list(Array.from({ length: 1_001 }, (_, at) => queue(`q${at}`))),
      diverts: missing,
    });
    const document = (await source("address", "a")) as { queues: unknown[]; more: boolean; diverts: unknown[] };
    expect([document.queues.length, document.more, document.diverts]).toEqual([1_000, true, []]);
  });

  test("of a topic and of a subscription is the row of its list", async () => {
    const replies = {
      topics: beans([{ Name: "prices", EnqueueCount: 2 }]),
      subscriptions: beans([
        { ClientId: "c", SubscriptionName: "s", DestinationName: "prices" },
        { ClientId: "c", SubscriptionName: "t", DestinationName: "other" },
      ]),
    };
    const { source } = await classic(replies);
    const subscription = { client_id: "c", name: "s", topic: "prices" };
    expect(await source("topic", "prices")).toEqual({ name: "prices", enqueued: 2, subscriptions: [subscription] });
    expect(await source("subscription", "c/s")).toEqual(subscription);
  });

  test("of what is gone is refused by its name", async () => {
    const { source } = await classic({ topics: beans([]), subscriptions: missing });
    expect(await refusalOf(source("topic", "prices"))).toEqual({ kind: "query", message: "There is no topic prices." });
    expect(await refusalOf(source("subscription", "c/s"))).toEqual({
      kind: "query",
      message: "There is no subscription c/s.",
    });
  });
});
