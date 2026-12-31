/** A topic's source: what is known of it while it stays closed. */
import { describe, expect, test } from "bun:test";
import { createTopics } from "../../src/objects";
import { readSource } from "../../src/source";
import { connected, failureOf } from "../helpers/client";
import { TOKEN } from "../helpers/credentials";
import { brokerSettings, type FakeTopic, KEEPS_ALL, reason, texts } from "../helpers/pulsar-server";

const PATH = ["acme", "shop", "orders"];
const NAME = PATH.join("/");
const LETS_GO = { retentionTimeInMinutes: 5, retentionSizeInMB: 1 };

async function source(topics: Record<string, FakeTopic>, path = PATH) {
  const own = await connected({ topics });
  const read = async (kind = "topic") => {
    const { parts } = await readSource(createTopics(), own.reader(), own.client.search, path, kind);
    return Object.fromEntries(
      parts.map((part) => [part.id, "text" in part ? JSON.parse(part.text) : part.unavailable]),
    );
  };
  return { ...own, read };
}

test("a topic's storage, subscriptions, settings and schema", async () => {
  const schema = {
    type: "AVRO",
    version: 3,
    data: '{"type":"record","name":"R"}',
    properties: { MARKER: "x" },
    timestamp: 1,
  };
  const { read, server } = await source({
    [NAME]: {
      ledgers: [
        ["9007199254740993", texts(3)],
        ["12", texts(1)],
      ],
      cursors: ["billing", "a%2Fb+c", "%"],
      schema,
    },
  });
  const parts = await read();
  expect(Object.keys(parts)).toEqual(["storage", "subscriptions", "settings", "schema"]);
  expect(parts.storage.ledgers).toHaveLength(2);
  expect(Object.keys(parts.storage.ledgers[0])).toEqual(["ledgerId", "entries", "size", "timestamp", "isOffloaded"]);
  expect(parts.subscriptions).toEqual(["%", "a/b c", "billing"]);
  expect(parts.settings).toMatchObject({
    reading: "The settings keep every message, so a read needs no mayOpen.",
    retention: KEEPS_ALL,
    timeToLive: 0,
    inactiveTopics: { deleteWhileInactive: true },
  });
  expect(parts.schema).toEqual({ type: "AVRO", version: 3, data: { type: "record", name: "R" } });
  expect(server.opened()).toEqual([]);
});

test("every digit of a ledger's number", async () => {
  const own = await connected({ topics: { [NAME]: { ledgers: [["9007199254740993", texts(3)]] } } });
  const { parts } = await readSource(createTopics(), own.reader(), own.client.search, PATH, "topic");
  expect(JSON.stringify(parts)).toContain("9007199254740993");
});

test("global policies stand beside the settings, and the sentence is about both", async () => {
  const { read, server } = await source({ [NAME]: { global: { "global-retention": LETS_GO } } });
  const { settings } = await read();
  expect(settings).toMatchObject({ retention: KEEPS_ALL, globalPolicies: { retention: LETS_GO } });
  expect(settings.reading).toContain("so a read needs mayOpen.");
  server.topics.set(NAME, {});
  expect(Object.keys((await read()).settings)).not.toContain("globalPolicies");
});

test("the broker's default for an expiry counts, and one that cannot be read is told", async () => {
  const { read, server } = await source({ [NAME]: { cursors: ["billing"] } });
  const parts = await read();
  expect(parts.settings.reading).toBe("The settings keep every message, so a read needs no mayOpen.");
  expect(JSON.stringify(parts)).not.toContain("SECRET-OF-THE-BROKER");
  server.answers.set("broker-settings", brokerSettings("7"));
  expect((await read()).settings.reading).toContain("so a read needs mayOpen.");
  server.answers.set("broker-settings", reason(401, "MARKER"));
  expect((await read()).settings.reading).toBe(
    "The settings keep every message, so a read needs no mayOpen. The broker's own default for the expiry of subscriptions, which applies here, could not be read.",
  );
});

test("a server that keeps no settings for a topic says so there alone", async () => {
  const { read, server } = await source({ [NAME]: { ledgers: [["1", texts(1)]] } });
  for (const name of ["retention", "time-to-live", "backlog-quota", "inactive"]) {
    for (const each of [name, `global-${name}`]) server.answers.set(each, reason(405, "Topic level policies MARKER"));
  }
  const parts = await read();
  expect(parts.settings).toBe(
    "The topic's settings cannot be read, so each read of messages needs mayOpen in the request.",
  );
  expect(parts.storage.ledgers).toHaveLength(1);
  expect(parts.schema).toBe("This topic has no schema.");
});

test("a topic with nothing but itself, whose settings let messages go", async () => {
  const { read } = await source({ [NAME]: { retention: LETS_GO, timeToLive: null, quotas: null } });
  expect(await read()).toMatchObject({
    subscriptions: "This topic has no subscription.",
    settings: {
      reading:
        "Once the topic is open, the server may delete messages, subscriptions or the topic by these settings or by an expiry of subscriptions, so a read needs mayOpen.",
      timeToLive: null,
    },
    schema: "This topic has no schema.",
  });
});

test("a name the server takes no request for a schema with leaves the rest of the source", async () => {
  const { read, server } = await source({ [NAME]: {} });
  server.answers.set("schema", { status: 412 });
  const parts = await read();
  expect(parts.schema).toBe("The server does not give the schema of a topic with such a name.");
  expect(parts.settings).toBeObject();
});

test("a sign-in that shows only once a text inside the answer is read is not shown", async () => {
  const hidden = TOKEN.replace("a-token", "\\u0061-token");
  const { read, server } = await source({
    [NAME]: { schema: { type: "JSON", version: 0, data: `{"name":"${hidden}"}` } },
  });
  const sentence = "The server's answer repeats what this connection signs in with, so it is not shown.";
  expect((await failureOf(read())).message).toStartWith(sentence);
  server.topics.set(NAME, { cursors: [TOKEN.replaceAll("-", "%2D").replaceAll("+", "%2B")] });
  expect((await failureOf(read())).message).toStartWith(sentence);
});

test("a schema that is no JSON is its text", async () => {
  const { read, server } = await source({ [NAME]: { schema: { type: "STRING", version: 0, data: "" } } });
  expect((await read()).schema).toEqual({ type: "STRING", version: 0, data: "" });
  server.topics.set(NAME, { schema: { type: "JSON", version: 0, data: "{broken" } });
  expect((await read()).schema.data).toBe("{broken");
});

test("a topic with partitions has the ledgers of each and the subscriptions of all once", async () => {
  const { read, server } = await source({
    [NAME]: { partitions: 2, timeToLive: 60 },
    [`${NAME}-partition-0`]: { ledgers: [["1", texts(1)]], cursors: ["a", "b"] },
    [`${NAME}-partition-1`]: { ledgers: [["2", texts(1)]], cursors: ["b"] },
  });
  const parts = await read("partitioned_topic");
  expect(parts.partitions).toBe("This topic has 2 partitions.");
  expect(parts.storage.map(({ topic }: { topic: string }) => topic)).toEqual(
    [0, 1].map((at) => `persistent://${NAME}-partition-${at}`),
  );
  expect(parts.subscriptions).toEqual(["a", "b"]);
  // The time to live only counts where there is a subscription, which only a partition has.
  expect(parts.settings.reading).toContain("needs mayOpen.");
  expect(server.opened()).toEqual([]);
});

test("one partition is told as one", async () => {
  const { read } = await source({ [NAME]: { partitions: 1 } });
  expect((await read("partitioned_topic")).partitions).toBe("This topic has 1 partition.");
});

test("more partitions than are shown are counted, whatever number the server states", async () => {
  const last = `${NAME}-partition-299`;
  const { read, server } = await source({ [NAME]: { partitions: 300 }, [last]: { cursors: ["late"] } });
  const parts = await read("partitioned_topic");
  expect(parts.storage).toHaveLength(256);
  expect(parts["more-partitions"]).toBe("The storage of the first 256 of 300 partitions is shown.");
  expect(parts.subscriptions).toEqual(["late"]);
  server.answers.set("partitions", { body: { partitions: 100_000 } });
  expect((await read("partitioned_topic")).storage).toHaveLength(256);
});

test("a partition has the settings and the schema of the topic it belongs to", async () => {
  const { read, server } = await source(
    { [NAME]: { partitions: 1 }, [`${NAME}-partition-0`]: { ledgers: [["1", texts(1)]] } },
    ["acme", "shop", "orders-partition-0"],
  );
  expect((await read()).settings.retention).toEqual(KEEPS_ALL);
  expect(server.requests.at(-1)?.path).not.toContain("partition-0");
});

test("a partition without its topic says that its settings are not known", async () => {
  const { read, server } = await source({ "acme/shop/x-partition-3": {} }, ["acme", "shop", "x-partition-3"]);
  expect((await read()).settings).toBe(
    "The topic's settings cannot be read, so each read of messages needs mayOpen in the request.",
  );
  expect(server.opened()).toEqual([]);
});

test("more ledgers and subscriptions than are shown are counted", async () => {
  const { read } = await source({
    [NAME]: {
      ledgers: Array.from({ length: 300 }, (_, at) => [String(at + 1), texts(1)] as const),
      cursors: Array.from({ length: 300 }, (_, at) => `s${at}`),
    },
  });
  const parts = await read();
  expect([parts.storage.ledgers.length, parts.storage.more]).toEqual([256, "44 ledgers more"]);
  expect(parts.subscriptions).toHaveLength(256);
  expect(parts["more-subscriptions"]).toBe("The first 256 of 300 subscriptions are shown.");
});

describe("a part the user may not read", () => {
  test("says so and who may, beside the others", async () => {
    const { read, server } = await source({ [NAME]: {} });
    server.answers.set("retention", reason(403, "MARKER"));
    const parts = await read();
    expect(parts.settings).toBe(
      "This user may not read the topic's settings, which a tenant administrator may, so each read of messages needs mayOpen in the request.",
    );
    expect(parts.storage).toMatchObject({ ledgers: [] });
  });

  test("ends the call where there is no other", async () => {
    const { read, server } = await source({ [NAME]: {} });
    for (const name of ["retention", "internal-info", "schema"]) server.answers.set(name, reason(403, "MARKER"));
    expect(await failureOf(read())).toMatchObject({
      kind: "permission",
      message: "This user may not read this topic.",
    });
  });

  test("is no excuse for another failure", async () => {
    const { read, server } = await source({ [NAME]: {} });
    server.answers.set("schema", { status: 503 });
    expect((await failureOf(read())).kind).toBe("database");
  });
});

test("a scalable topic says how its messages are read", async () => {
  const { read, server } = await source({ [NAME]: {} });
  server.answers.set("scalable", { body: [`topic://${NAME}`] });
  expect(await read("scalable_topic")).toEqual({
    messages:
      "A scalable topic keeps its messages in segments, which the admin API does not read. Use a Pulsar client.",
  });
});

test("a part longer than 1 MiB says so", async () => {
  const { read } = await source({ [NAME]: { schema: { type: "JSON", version: 0, data: "x".repeat(1_100_000) } } });
  expect((await read()).schema).toBe("This is longer than 1 MiB of JSON, the most that is shown.");
});
