/**
 * Whether a topic may be opened: by its settings, by the user's word and by the connection's mode. After every refusal
 * the server is asked whether anything that opens a topic had reached it.
 */
import { describe, expect, test } from "bun:test";
import { mayOpen, openingFor } from "../../src/opening";
import { connected, failureOf } from "../helpers/client";
import {
  brokerSettings,
  type FakeTopic,
  type Handler,
  KEEPS_ALL,
  NO_QUOTAS,
  page,
  reason,
} from "../helpers/pulsar-server";

const topic = { tenant: "acme", namespace: "shop", topic: "orders" };
const NAME = "acme/shop/orders";
const ASK = { mayOpen: false, readOnly: false };
const OPENS = "Reading makes the server open this topic if no client uses it";
const TO_READ = 'Nothing was read. To read it all the same, add "mayOpen": true.';
const ON_READ_ONLY = "Nothing was read. A read-only connection reads only topics whose settings keep everything.";
const DELETES = `${OPENS}, and by its settings the server may then delete messages, subscriptions or the topic.`;
const FORBIDDEN = `${OPENS}. This user may not read the topic's settings, which a tenant administrator may, so it is not known whether the server would then delete something.`;

const EVICTS = { ...NO_QUOTAS, message_age: { limitTime: 5, policy: "consumer_backlog_eviction" } };
const NOT_KNOWN = `${OPENS}. The topic's settings cannot be read, so it is not known whether the server would then delete something.`;
const subscribed = { cursors: ["billing"] };
const NOTHING_KEPT = { retentionTimeInMinutes: 0, retentionSizeInMB: 0 };
/** The requests for the topic's settings that decide, by name. */
const OF_TOPIC = [
  "retention",
  "time-to-live",
  "backlog-quota",
  "global-retention",
  "global-time-to-live",
  "global-backlog-quota",
];

describe("the settings", () => {
  test.each<[string, FakeTopic]>([
    ["everything kept, no subscription", {}],
    ["everything kept, a subscription", subscribed],
    ["the settings nobody made are none", { ...subscribed, timeToLive: null, expiry: null, quotas: null }],
    ["an expiry and a time to live of 0", { ...subscribed, timeToLive: 0, expiry: 0 }],
    ["a quota that holds a producer back", { ...subscribed, quotas: { a: { policy: "producer_exception" } } }],
    ["what only touches subscriptions, where there is none", { timeToLive: 5, expiry: 1, quotas: EVICTS }],
    [
      "global policies that keep everything too",
      {
        ...subscribed,
        global: { "global-retention": KEEPS_ALL, "global-time-to-live": 0, "global-backlog-quota": NO_QUOTAS },
      },
    ],
  ])("keep everything: %s", async (_what, settings) => {
    const { server, reader } = await connected({ topics: { [NAME]: settings } });
    for (const readOnly of [false, true]) {
      const own = reader();
      // oxlint-disable-next-line no-await-in-loop -- one connection after another.
      const opening = await openingFor(own, topic, { mayOpen: false, readOnly });
      expect(mayOpen(opening, own, topic)).toBe(true);
      expect(mayOpen(opening, reader(), topic)).toBe(false);
      expect(mayOpen(opening, own, { ...topic, topic: "other" })).toBe(false);
    }
    expect(server.opened()).toEqual([]);
  });

  test.each<[string, FakeTopic]>([
    ["no retention", { retention: { retentionTimeInMinutes: 0, retentionSizeInMB: 0 } }],
    ["an hour", { retention: { retentionTimeInMinutes: 60, retentionSizeInMB: -1 } }],
    ["a size", { retention: { retentionTimeInMinutes: -1, retentionSizeInMB: 100 } }],
    ["a retention nobody made", { retention: null }],
    ["a retention of another form", { retention: ["MARKER"] }],
    ["a time to live", { ...subscribed, timeToLive: 5 }],
    ["an expiry of subscriptions", { ...subscribed, expiry: 1 }],
    ["a quota that moves subscriptions", { ...subscribed, quotas: EVICTS }],
    ["a quota of an unknown policy", { ...subscribed, quotas: { a: { policy: "MARKER" } } }],
    ["quotas of another form", { ...subscribed, quotas: [7] }],
    ["a time to live of another form", { ...subscribed, timeToLive: { MARKER: 0 } }],
    ["an expiry of another form", { ...subscribed, expiry: { MARKER: 0 } }],
    ["a global retention", { global: { "global-retention": NOTHING_KEPT } }],
    ["a global time to live", { ...subscribed, global: { "global-time-to-live": 5 } }],
    ["a global quota that moves subscriptions", { ...subscribed, global: { "global-backlog-quota": EVICTS } }],
  ])("may let something go: %s", async (_what, settings) => {
    const { server, reader } = await connected({ topics: { [NAME]: settings } });
    const { kind, message } = await failureOf(openingFor(reader(), topic, ASK));
    expect([kind, message]).toEqual(["query", `${DELETES} ${TO_READ}`]);
    const onReadOnly = await failureOf(openingFor(reader(), topic, { ...ASK, readOnly: true }));
    expect(onReadOnly.message).toBe(`${DELETES} ${ON_READ_ONLY}`);
    expect(server.opened()).toEqual([]);
  });

  test("that only touch subscriptions count where the server does not say whether there is one", async () => {
    const { server, reader } = await connected({ topics: { [NAME]: { timeToLive: 5 } } });
    server.answers.set("internal-info", { body: { version: 1, ledgers: [] } });
    expect((await failureOf(openingFor(reader(), topic, ASK))).message).toBe(`${DELETES} ${TO_READ}`);
  });

  test("may not be read, each of them with either status", async () => {
    const { server, reader } = await connected({ topics: { [NAME]: subscribed } });
    for (const name of [...OF_TOPIC, "subscription-expiry"]) {
      for (const status of [401, 403]) {
        server.answers.set(name, reason(status, "Unauthorized MARKER"));
        // oxlint-disable-next-line no-await-in-loop -- one answer after another.
        const { kind, message } = await failureOf(openingFor(reader(), topic, ASK));
        expect([kind, message]).toEqual(["query", `${FORBIDDEN} ${TO_READ}`]);
      }
      server.answers.delete(name);
    }
    server.answers.set("retention", reason(403, "MARKER"));
    const { message } = await failureOf(openingFor(reader(), topic, { ...ASK, readOnly: true }));
    expect(message).toBe(`${FORBIDDEN} ${ON_READ_ONLY}`);
    expect(server.opened()).toEqual([]);
  });

  test("are not known on a server that keeps none for a topic", async () => {
    const { server, reader } = await connected({ topics: { [NAME]: subscribed } });
    for (const name of OF_TOPIC) {
      server.answers.set(name, reason(405, "Topic level policies is disabled, MARKER"));
      // oxlint-disable-next-line no-await-in-loop -- one answer after another.
      const { kind, message } = await failureOf(openingFor(reader(), topic, ASK));
      expect([kind, message]).toEqual(["query", `${NOT_KNOWN} ${TO_READ}`]);
      server.answers.delete(name);
    }
    expect(server.opened()).toEqual([]);
  });

  test("of a server that fails to answer fail the run with it", async () => {
    const { server, reader } = await connected({ topics: { [NAME]: {} } });
    server.answers.set("retention", page(503));
    expect((await failureOf(openingFor(reader(), topic, ASK))).message).toBe(
      "The server or its proxy cannot answer now.",
    );
    server.answers.set("internal-info", page(401));
    expect((await failureOf(openingFor(reader(), topic, ASK))).kind).toBe("authentication");
    expect(server.opened()).toEqual([]);
  });
});

describe("the broker's default for the expiry of subscriptions", () => {
  const settled = async (settings: FakeTopic, answer: Handler) => {
    const { server, reader } = await connected({
      topics: { [NAME]: settings },
      answers: { "broker-settings": answer },
    });
    const outcome = await openingFor(reader(), topic, ASK).then(
      () => "opened",
      ({ message }: Error) => message,
    );
    return { outcome, asked: server.asked().includes("broker-settings") };
  };

  test.each<[string, FakeTopic, Handler, string, boolean]>([
    ["none", subscribed, brokerSettings("0"), "opened", true],
    ["one", subscribed, brokerSettings("7"), `${DELETES} ${TO_READ}`, true],
    ["one where there is no subscription", {}, brokerSettings("7"), "opened", false],
    ["one under the namespace's own of none", { ...subscribed, expiry: 0 }, brokerSettings("7"), "opened", false],
    ["another form", subscribed, brokerSettings({ MARKER: 0 }), `${DELETES} ${TO_READ}`, true],
    ["no such setting", subscribed, { body: {} }, `${DELETES} ${TO_READ}`, true],
    ["a refusal", subscribed, reason(401, "Unauthorized MARKER"), "opened", true],
    ["a refusal of another status", subscribed, reason(403, "MARKER"), "opened", true],
    ["no such request", subscribed, page(404), "opened", true],
    ["a failure", subscribed, page(503), "The server or its proxy cannot answer now.", true],
  ])("is %s", async (_what, settings, answer, outcome, asked) => {
    expect(await settled(settings, answer)).toEqual({ outcome, asked });
  });
});

describe("a partition", () => {
  const partition = { ...topic, topic: "orders-partition-1" };

  test("is asked for by the settings of its topic", async () => {
    const { server, reader } = await connected({
      topics: { [NAME]: { partitions: 2 }, [`${NAME}-partition-1`]: subscribed },
    });
    const own = reader();
    expect(mayOpen(await openingFor(own, partition, ASK), own, partition)).toBe(true);
    const paths = server.requests.map(({ path }) => path.replace("/admin/v2/", ""));
    expect(paths.toSorted()).toEqual([
      "brokers/configuration/runtime",
      "namespaces/acme/shop/subscriptionExpirationTime",
      "persistent/acme/shop/orders-partition-1/internal-info",
      "persistent/acme/shop/orders/backlogQuotaMap?applied=true",
      "persistent/acme/shop/orders/backlogQuotaMap?isGlobal=true",
      "persistent/acme/shop/orders/messageTTL?applied=true",
      "persistent/acme/shop/orders/messageTTL?isGlobal=true",
      "persistent/acme/shop/orders/retention?applied=true",
      "persistent/acme/shop/orders/retention?isGlobal=true",
    ]);
  });

  test("by its name alone, of no topic, is not known to keep anything", async () => {
    const { server, reader } = await connected({ topics: { [`${NAME}-partition-1`]: {} } });
    const { kind, message } = await failureOf(openingFor(reader(), partition, ASK));
    expect([kind, message]).toEqual(["query", `${NOT_KNOWN} ${TO_READ}`]);
    expect(server.opened()).toEqual([]);
  });

  test.each(["a-partition-1-partition-2", "-partition-1", "orders-partition-٣"])(
    "whose settings the server gives under no name is not known to keep anything: %s",
    async (name) => {
      const { server, reader } = await connected({ topics: { [NAME]: {}, [`acme/shop/${name}`]: {} } });
      const { message } = await failureOf(openingFor(reader(), { ...topic, topic: name }, ASK));
      expect(message).toBe(`${NOT_KNOWN} ${TO_READ}`);
      expect(server.opened()).toEqual([]);
    },
  );
});

test.each([
  ["2147483647", "orders"],
  ["2147483648", "orders-partition-2147483648"],
  ["01", "orders-partition-01"],
])("a topic whose name ends in the number %s is asked for by the settings of %s", async (number, asked) => {
  const named = { ...topic, topic: `orders-partition-${number}` };
  const own = `acme/shop/${named.topic}`;
  const { server, reader } = await connected({ topics: { [NAME]: {}, [own]: { retention: NOTHING_KEPT } } });
  const work = openingFor(reader(), named, { ...ASK, readOnly: true });
  if (asked === "orders") await work;
  else expect((await failureOf(work)).message).toBe(`${DELETES} ${ON_READ_ONLY}`);
  expect(server.requests.at(-1)?.path).toContain(`/persistent/acme/shop/${asked}/retention?`);
});

describe("the user's word", () => {
  test("opens any topic on a connection that may write, with nothing asked", async () => {
    const { server, reader } = await connected({ topics: { [NAME]: { retention: null } } });
    const own = reader();
    expect(mayOpen(await openingFor(own, topic, { mayOpen: true, readOnly: false }), own, topic)).toBe(true);
    expect(server.asked()).toEqual([]);
  });

  test("is refused on a read-only one, with nothing sent", async () => {
    const { server, reader } = await connected({ topics: { [NAME]: {} } });
    expect(await failureOf(openingFor(reader(), topic, { mayOpen: true, readOnly: true }))).toMatchObject({
      kind: "refused-before-send",
      message: "A read-only connection takes no mayOpen, since opening a topic may delete messages. Nothing was sent.",
    });
    expect(server.asked()).toEqual([]);
  });
});

test("a topic that is not there is told as that", async () => {
  const { server, reader } = await connected();
  expect((await failureOf(openingFor(reader(), topic, ASK))).message).toBe(
    "The topic does not exist, or the server cannot read it now.",
  );
  expect(server.opened()).toEqual([]);
});
