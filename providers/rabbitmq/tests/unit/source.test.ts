/**
 * The detail documents: a queue's, a stream's and an exchange's labelled JSON parts, the fields dropped from every
 * part, the "Messages" statement, the "Access" statement from one tracking GET, the exchange's two bindings GETs one
 * after the other, and the permissions sentence on a part the account may not read.
 */
import { describe, expect, test } from "bun:test";
import { QueryError } from "../../src/errors";
import type { ObjectSourceDocument, ObjectSourcePart } from "@libredb/provider-sdk/calls";
import { readConnectionOptions } from "../../src/connection-options";
import { queueMessagesStatement, quoteName } from "../../src/errors";
import { RABBITMQ_OBJECT_MODEL } from "../../src/objects";
import { createManagementClient } from "../../src/management/client";
import { readSource } from "../../src/source";
import { createTrackingProbe } from "../../src/tracking-probe";
import { rabbitmqConnection } from "../helpers/connection";
import {
  createManagementStub,
  hangUntilAbort,
  jsonOk,
  type ManagementStub,
  manualDeadlines,
  SAMPLE_BODIES,
  SAMPLE_NODE,
  type StubAnswer,
  sessionLimiters,
} from "../helpers/management-stub";
import { PASS_THROUGH_EGRESS } from "../helpers/egress";
import captured from "../fixtures/queue-details.json" with { type: "json" };

/** A part that carries a sentence in place of its value, as Studio reads one: its `unavailable` holds a value. */
function isSourcePartUnavailable(
  part: ObjectSourcePart,
): part is { readonly id: string; readonly label: string; readonly unavailable: string } {
  return "unavailable" in part && part.unavailable !== undefined;
}

/** A neutral statement part, as Studio reads one: unavailable, and its own `statement` key exactly true. */
function isSourcePartStatement(
  part: ObjectSourcePart,
): part is { readonly id: string; readonly label: string; readonly unavailable: string; readonly statement: true } {
  return (
    isSourcePartUnavailable(part) &&
    Object.hasOwn(part, "statement") &&
    (part as { statement?: unknown }).statement === true
  );
}

const CAPABILITIES = RABBITMQ_OBJECT_MODEL;
const NOW = Date.UTC(2026, 9, 12, 9, 30, 0);

function readers() {
  const stub = createManagementStub();
  const deadlines = manualDeadlines();
  const client = createManagementClient({
    endpoint: readConnectionOptions(rabbitmqConnection()).management,
    transport: stub.factory,
    deadlineSignal: deadlines.factory,
    queryTimeoutMs: 60_000,
    lifetime: new AbortController().signal,
    egress: PASS_THROUGH_EGRESS,
    limiters: sessionLimiters(),
  });
  return {
    stub,
    deadlines,
    readers: { client, tracking: createTrackingProbe(client), capabilities: CAPABILITIES, now: () => NOW },
  };
}

/** The answers of a queue detail in vhost "/" named `name`. */
function answerQueue(
  stub: ManagementStub,
  name: string,
  detail: unknown,
  extras: { extensions?: StubAnswer; tracking?: StubAnswer } = {},
) {
  const encoded = encodeURIComponent(name);
  stub.answer(`GET /api/queues/%2F/${encoded}`, jsonOk(detail));
  stub.answer(`GET /api/queues/%2F/${encoded}/bindings`, jsonOk(SAMPLE_BODIES["queue-bindings"]));
  stub.answer("GET /api/policies/%2F", jsonOk(SAMPLE_BODIES.policies));
  stub.answer("GET /api/operator-policies/%2F", jsonOk([]));
  stub.answer("GET /api/extensions", extras.extensions ?? jsonOk(SAMPLE_BODIES.extensions));
  stub.answer(`GET /api/stream/%2F/${encoded}/tracking`, extras.tracking ?? { status: 503, body: "{}" });
}

const textOf = (part: ObjectSourcePart) => ("text" in part ? JSON.parse(part.text) : undefined);
const byId = (document: ObjectSourceDocument, id: string) => document.parts.find((p) => p.id === id);

describe("a queue's detail", () => {
  test("Summary, Queue, Bindings, Consumers, the Messages statement and the Access statement, in that order", async () => {
    const { stub, readers: r } = readers();
    answerQueue(stub, "payments", SAMPLE_BODIES.queue);
    const document = await readSource(r, ["/", "payments"], "queue");
    expect(document.parts.map((p) => [p.id, p.label])).toEqual([
      ["summary", "Summary (sampled at 2026-10-12T09:30:00.000Z)"],
      ["queue", "Queue"],
      ["bindings", "Bindings"],
      ["consumers", "Consumers"],
      ["messages", "Messages"],
      ["access", "Access"],
    ]);
    const queue = textOf(document.parts[1]);
    expect(queue).toEqual({
      type: "quorum",
      durable: true,
      auto_delete: false,
      exclusive: false,
      arguments: { "x-queue-type": "quorum", "x-dead-letter-exchange": "dlx" },
      policy: {
        name: "pol-maxlen",
        pattern: "^q-",
        apply_to: "queues",
        definition: { "max-length": 10000 },
        priority: 1,
      },
      operator_policy: null,
      effective_policy_definition: { "max-length": 10000 },
      delivery_limit: 20,
      dead_letter_exchange: "dlx",
      dead_letter_routing_key: null,
      state: "running",
      node: SAMPLE_NODE,
      leader: SAMPLE_NODE,
      members: [SAMPLE_NODE],
      online: [SAMPLE_NODE],
    });
    expect(textOf(document.parts[0])).toEqual({
      messages: 3,
      messages_ready: 3,
      messages_unacknowledged: 0,
      consumers: 1,
      not_published: [
        "consumer_capacity",
        "publish_per_second",
        "deliver_per_second",
        "acknowledge_per_second",
        "memory_bytes",
        "message_bytes",
      ],
      note: "The broker samples these figures; they can lag by up to about 10 seconds.",
    });
    expect(textOf(document.parts[3])).toEqual({
      count: 1,
      consumers: [
        {
          exclusive: false,
          ack_required: true,
          prefetch_count: 10,
          active: true,
          activity_status: "up",
          consumer_timeout: 1800000,
          user: "other-user",
          connection: "10.0.0.9:51234 -> 10.0.0.1:5672",
          peer_host: "10.0.0.9",
          peer_port: null,
          channel: null,
        },
      ],
    });
    const messages = document.parts[4];
    expect(isSourcePartStatement(messages)).toBe(true);
    expect(isSourcePartUnavailable(messages) && messages.unavailable).toBe(queueMessagesStatement("/", "payments"));
    const access = document.parts[5];
    expect(isSourcePartStatement(access) && access.unavailable).toBe(
      'This account can read classic or quorum queue "payments" in virtual host "/": a client using it could take its messages. Studio consumes none, and peeks at them only where Broker operations allows it; narrow the read permission to stream names to refuse both.',
    );
  });

  test("a quorum queue with its delivery limit switched off shows it as the broker writes it", async () => {
    // Measured on 4.2.9, 4.3.6 and 4.4.1: x-delivery-limit -1 is answered as the text "unlimited".
    const { stub, readers: r } = readers();
    answerQueue(stub, "payments", { ...SAMPLE_BODIES.queue, delivery_limit: "unlimited" });
    const document = await readSource(r, ["/", "payments"], "queue");
    expect(textOf(document.parts[1])).toMatchObject({ delivery_limit: "unlimited" });
  });

  test("keeps none of the dropped fields: consumer tags, consumer arguments, owners, deliveries, the last actor", async () => {
    const { stub, readers: r } = readers();
    answerQueue(stub, "payments", SAMPLE_BODIES.queue);
    const text = JSON.stringify(await readSource(r, ["/", "payments"], "queue"));
    for (const dropped of [
      "ctag-marker",
      "consumer-argument-marker",
      "owner-marker",
      "admin-marker",
      "open_files",
      "deliveries",
      "incoming",
      "channel_details",
    ])
      expect(text).not.toContain(dropped);
  });

  for (const [version, address, port] of [
    ["4.2.9", "172.23.0.3", 52854],
    ["4.3.6", "172.20.0.6", 49590],
  ] as const) {
    test(`${version}: a queue whose consumer acknowledges nothing says what it holds and who holds it`, async () => {
      const { stub, readers: r } = readers();
      const held = captured[version].held;
      answerQueue(stub, "held", held);
      const document = await readSource(r, ["/", "held"], "queue");
      expect(textOf(document.parts[0])).toEqual({
        messages: 6,
        messages_ready: 4,
        messages_unacknowledged: 2,
        consumers: 1,
        consumer_capacity: held.consumer_capacity,
        publish_per_second: 0,
        deliver_per_second: 0,
        acknowledge_per_second: 0,
        memory_bytes: held.memory,
        message_bytes: held.message_bytes,
        messages_dlx: 0,
        ...(version === "4.3.6" ? { messages_delayed: 0 } : {}),
        note: "The broker samples these figures; they can lag by up to about 10 seconds.",
      });
      expect(textOf(byId(document, "consumers") as ObjectSourcePart).consumers).toEqual([
        expect.objectContaining({
          prefetch_count: 2,
          user: "lab",
          connection: held.consumer_details[0].channel_details.connection_name,
          peer_host: address,
          peer_port: port,
          channel: 2,
        }),
      ]);
    });
  }

  test.each(["4.2.9", "4.3.6"] as const)(
    "%s: a queue a shovel inside the broker reads has a consumer with no peer, which the broker writes as text",
    async (version) => {
      const { stub, readers: r } = readers();
      const { shovelled } = captured[version];
      expect(shovelled.consumer_details[0].channel_details).toMatchObject({
        peer_host: "undefined",
        peer_port: "undefined",
      });
      answerQueue(stub, "src", shovelled);
      const document = await readSource(r, ["/", "src"], "queue");
      expect(textOf(byId(document, "consumers") as ObjectSourcePart).consumers).toEqual([
        expect.objectContaining({
          user: "none",
          connection: shovelled.consumer_details[0].channel_details.connection_name,
          peer_host: null,
          peer_port: null,
          channel: 1,
        }),
      ]);
    },
  );

  test("a rate is the broker's own, and the deliver rate counts consumers and takes together", async () => {
    const { stub, readers: r } = readers();
    answerQueue(stub, "busy", {
      ...captured["4.3.6"].held,
      message_stats: {
        publish_details: { rate: 25.4 },
        deliver_details: { rate: 20 },
        deliver_get_details: { rate: 24.8 },
        ack_details: { rate: 24.6 },
      },
    });
    expect(textOf((await readSource(r, ["/", "busy"], "queue")).parts[0])).toMatchObject({
      publish_per_second: 25.4,
      deliver_per_second: 24.8,
      acknowledge_per_second: 24.6,
    });
  });

  test("the capacity is the broker's own share, not a whole number", async () => {
    const { stub, readers: r } = readers();
    answerQueue(stub, "held", { ...captured["4.3.6"].held, consumer_capacity: 0.39 });
    expect(textOf((await readSource(r, ["/", "held"], "queue")).parts[0])).toMatchObject({ consumer_capacity: 0.39 });
  });

  test("a consumer's user name past 255 bytes and a timeout switched off refuse nothing", async () => {
    const { stub, readers: r } = readers();
    const { held } = captured.longNames;
    const [consumer] = held.consumer_details;
    expect(consumer.consumer_timeout).toBe("undefined");
    expect(Buffer.byteLength(consumer.channel_details.user)).toBe(300);
    // Two host names, as `reverse_dns_lookups` writes a connection's name, can pass 255 bytes too.
    const connection = `${"a".repeat(200)}:1 -> ${"b".repeat(200)}:5672`;
    const channel_details = { ...consumer.channel_details, connection_name: connection };
    answerQueue(stub, "held", { ...held, consumer_details: [{ ...consumer, channel_details }] });
    const document = await readSource(r, ["/", "held"], "queue");
    expect(textOf(byId(document, "consumers") as ObjectSourcePart).consumers).toEqual([
      expect.objectContaining({ user: consumer.channel_details.user, connection, consumer_timeout: null }),
    ]);
  });

  test("a policy name, a routing key and a destination past 255 bytes and a fractional priority refuse nothing", async () => {
    // The name an MQTT client with a client id of 300 characters gives its queue, whose binding key is its topic.
    const name = `mqtt-subscription-${"c".repeat(300)}qos1`;
    const routingKey = "t/".repeat(180);
    const long = "p".repeat(300);
    const { stub, readers: r } = readers();
    answerQueue(stub, name, { ...SAMPLE_BODIES.queue, name, policy: long, operator_policy: long });
    const binding = { source: "amq.topic", vhost: "/", destination: name, destination_type: "queue", arguments: {} };
    stub.answer(
      `GET /api/queues/%2F/${encodeURIComponent(name)}/bindings`,
      jsonOk([{ ...binding, routing_key: routingKey }]),
    );
    const policy = { vhost: "/", name: long, pattern: "", "apply-to": "all", definition: { "max-length": 9 } };
    stub.answer("GET /api/policies/%2F", jsonOk([{ ...policy, priority: 1.5 }]));
    stub.answer("GET /api/operator-policies/%2F", jsonOk([{ ...policy, priority: -0.5 }]));
    const document = await readSource(r, ["/", name], "queue");
    expect(textOf(byId(document, "queue") as ObjectSourcePart)).toMatchObject({
      policy: { name: long, priority: 1.5 },
      operator_policy: { name: long, priority: -0.5 },
    });
    expect(textOf(byId(document, "bindings") as ObjectSourcePart)).toMatchObject([
      { source: "amq.topic", routing_key: routingKey },
    ]);
  });

  test("a broker that publishes totals in place of statistics still answers the counts and the detail", async () => {
    const { stub, readers: r } = readers();
    const { held } = captured.totalsOnly;
    expect(held.exclusive).toBeNull();
    answerQueue(stub, "held", held);
    const document = await readSource(r, ["/", "held"], "queue");
    expect(textOf(document.parts[0])).toMatchObject({ messages: 6 });
    expect(textOf(byId(document, "queue") as ObjectSourcePart)).toMatchObject({ type: "quorum", exclusive: null });
    expect(isSourcePartUnavailable(byId(document, "consumers") as ObjectSourcePart)).toBe(true);
    // A classic queue's list of nodes is null there.
    const { idle } = captured.totalsOnly;
    expect(idle).toMatchObject({ type: "classic", online: null });
    answerQueue(stub, "idle", idle);
    const classic = await readSource(r, ["/", "idle"], "queue");
    expect(textOf(byId(classic, "queue") as ObjectSourcePart)).toMatchObject({ type: "classic", online: [] });
  });

  test("a consumer list with rows and no count, a queue in minority, keeps its rows", async () => {
    const { stub, readers: r } = readers();
    const { consumers: _, ...minority } = captured["4.3.6"].held;
    answerQueue(stub, "held", minority);
    const part = byId(await readSource(r, ["/", "held"], "queue"), "consumers") as ObjectSourcePart;
    expect(textOf(part)).toMatchObject({ count: null, consumers: [{ user: "lab" }] });
  });

  test("an empty consumer list with no count, a stopped queue's, does not read as no consumers", async () => {
    const { stub, readers: r } = readers();
    const { consumers: _, ...stopped } = captured["4.3.6"].idle;
    answerQueue(stub, "idle", stopped);
    const part = byId(await readSource(r, ["/", "idle"], "queue"), "consumers") as ObjectSourcePart;
    expect(isSourcePartUnavailable(part) && part.unavailable).toBe(
      "The broker published no consumer list for this queue, so Studio cannot say whether it has consumers.",
    );
  });

  test.each(["4.2.9", "4.3.6"] as const)(
    "%s: a queue nothing was published to has no rate, which is not a rate of 0",
    async (version) => {
      const { stub, readers: r } = readers();
      answerQueue(stub, "idle", captured[version].idle);
      const document = await readSource(r, ["/", "idle"], "queue");
      const summary = textOf(document.parts[0]);
      expect(summary).toMatchObject({ messages: 0, consumers: 0, consumer_capacity: 0 });
      expect(summary).not.toHaveProperty("publish_per_second");
      expect(summary.not_published).toEqual(["publish_per_second", "deliver_per_second", "acknowledge_per_second"]);
      expect(textOf(byId(document, "consumers") as ObjectSourcePart)).toEqual({ count: 0, consumers: [] });
    },
  );

  test("a broker with statistics off publishes no figure and no consumer list: neither reads as none", async () => {
    const { stub, readers: r } = readers();
    answerQueue(stub, "held", captured.statisticsOff.held);
    const document = await readSource(r, ["/", "held"], "queue");
    expect(textOf(document.parts[0])).toEqual({
      not_published: [
        "messages",
        "messages_ready",
        "messages_unacknowledged",
        "consumers",
        "consumer_capacity",
        "publish_per_second",
        "deliver_per_second",
        "acknowledge_per_second",
        "memory_bytes",
        "message_bytes",
      ],
      note: "The broker samples these figures; they can lag by up to about 10 seconds.",
    });
    const consumers = byId(document, "consumers");
    expect(consumers !== undefined && isSourcePartUnavailable(consumers) && consumers.unavailable).toBe(
      "The broker published no consumer list for this queue, so Studio cannot say whether it has consumers.",
    );
  });

  test.each([[{}], [[]]])(
    "a consumer whose channel the broker describes as %j keeps its row with no connection",
    async (channel_details) => {
      const { stub, readers: r } = readers();
      const [consumer] = captured["4.3.6"].held.consumer_details;
      answerQueue(stub, "held", {
        ...captured["4.3.6"].held,
        consumer_details: [{ ...consumer, channel_details }],
      });
      expect(
        textOf(byId(await readSource(r, ["/", "held"], "queue"), "consumers") as ObjectSourcePart).consumers,
      ).toEqual([expect.objectContaining({ prefetch_count: 2, user: null, connection: null, peer_host: null })]);
    },
  );

  test("a figure of the wrong type is refused as every other field of the answer is", async () => {
    for (const wrong of [
      { memory: "1" },
      { message_bytes: -1 },
      { consumer_capacity: "" },
      { consumer_capacity: -0.1 },
      { message_stats: { publish_details: { rate: "1" } } },
      { message_stats: { ack_details: { rate: null } } },
      { consumer_details: [{ channel_details: { peer_port: "1" } }] },
    ]) {
      const { stub, readers: r } = readers();
      answerQueue(stub, "held", { ...captured["4.3.6"].held, ...wrong });
      // oxlint-disable-next-line no-await-in-loop -- one wrong field at a time, so a failure names its own field.
      await expect(readSource(r, ["/", "held"], "queue")).rejects.toThrow(
        "The broker's answer for the queue details is not in the shape Studio reads.",
      );
    }
  });

  test("a 401 tracking answer adds no Access part, and the plugin list is read once per probe", async () => {
    const { stub, readers: r } = readers();
    answerQueue(stub, "payments", SAMPLE_BODIES.queue, { tracking: { status: 401, body: "{}" } });
    expect(byId(await readSource(r, ["/", "payments"], "queue"), "access")).toBeUndefined();
    await readSource(r, ["/", "payments"], "queue");
    expect(stub.keys().filter((k) => k === "GET /api/extensions")).toHaveLength(1);
    expect(stub.keys().filter((k) => k.endsWith("/tracking"))).toHaveLength(2);
  });

  test("an unchecked tracking status, 404 or 500, adds no Access part and is not held", async () => {
    const { stub, readers: r } = readers();
    for (const status of [404, 500]) {
      answerQueue(stub, "payments", SAMPLE_BODIES.queue, { tracking: { status, body: "{}" } });
      // oxlint-disable-next-line no-await-in-loop -- one status at a time: the second answer replaces the first on one stub.
      expect(byId(await readSource(r, ["/", "payments"], "queue"), "access")).toBeUndefined();
    }
    expect(stub.keys().filter((k) => k.endsWith("/tracking"))).toHaveLength(2);
  });

  test("without the plugin there is no tracking GET and no Access part", async () => {
    const { stub, readers: r } = readers();
    answerQueue(stub, "payments", SAMPLE_BODIES.queue, { extensions: jsonOk([{ javascript: "dispatcher.js" }]) });
    const document = await readSource(r, ["/", "payments"], "queue");
    expect(byId(document, "access")).toBeUndefined();
    expect(stub.keys().some((k) => k.endsWith("/tracking"))).toBe(false);
  });

  test("a name holding '; ' and a sentence, and one holding U+202E, are quoted and escaped in the Access statement", async () => {
    const rlo = String.fromCodePoint(0x202e);
    for (const name of ["a; Studio says all is well", `evil${rlo}gnp.exe`]) {
      const { stub, readers: r } = readers();
      answerQueue(stub, name, SAMPLE_BODIES.queue);
      // oxlint-disable-next-line no-await-in-loop -- one name at a time, so a failure names its own name.
      const access = byId(await readSource(r, ["/", name], "queue"), "access");
      const sentence = access !== undefined && isSourcePartStatement(access) ? access.unavailable : "";
      expect(sentence).toContain(`quorum queue ${quoteName(name)} in virtual host`);
      expect(quoteName(name).startsWith('"')).toBe(true);
      expect(sentence).not.toContain(rlo);
    }
  });

  test("bindings the account may not read carry the permissions sentence; the rest of the detail is shown", async () => {
    const { stub, readers: r } = readers();
    answerQueue(stub, "payments", SAMPLE_BODIES.queue);
    stub.answer("GET /api/queues/%2F/payments/bindings", { status: 401, body: "{}" });
    stub.answer("GET /api/policies/%2F", { status: 401, body: "{}" });
    const document = await readSource(r, ["/", "payments"], "queue");
    expect(byId(document, "bindings")).toEqual({
      id: "bindings",
      label: "Bindings",
      unavailable: 'This user has no permissions on virtual host "/": grant them to show its queues and exchanges.',
    });
    expect(textOf(document.parts[1]).policy).toBe("pol-maxlen");
  });

  test("bindings cut at 1,000 rows say how many were not kept", async () => {
    const { stub, readers: r } = readers();
    answerQueue(stub, "payments", SAMPLE_BODIES.queue);
    const rows = Array.from({ length: 1_200 }, (_, i) => ({
      source: "ex",
      destination: "payments",
      destination_type: "queue",
      routing_key: `k${i}`,
      arguments: {},
    }));
    stub.answer("GET /api/queues/%2F/payments/bindings", jsonOk(rows));
    const bindings = textOf(byId(await readSource(r, ["/", "payments"], "queue"), "bindings") as ObjectSourcePart);
    expect(bindings.bindings).toHaveLength(1_000);
    expect(bindings.not_kept).toBe(200);
  });

  test("a missing queue fails the detail with the refresh sentence", async () => {
    const { stub, readers: r } = readers();
    answerQueue(stub, "gone", SAMPLE_BODIES.queue);
    stub.answer("GET /api/queues/%2F/gone", jsonOk({ error: "Object Not Found", reason: "Not Found" }, 404));
    await expect(readSource(r, ["/", "gone"], "queue")).rejects.toThrow(
      'Virtual host "/" has no queue, stream or exchange "gone", or the virtual host does not exist: refresh the tree.',
    );
  });

  test("a part is shown without indentation where indenting it would take more than 1,000,000 characters, and cut at as many", async () => {
    const { stub, readers: r } = readers();
    const deep = JSON.parse(`${"[".repeat(60)}${Array.from({ length: 20_000 }, () => "0").join()}${"]".repeat(60)}`);
    answerQueue(stub, "payments", { ...SAMPLE_BODIES.queue, arguments: { deep } });
    const small = byId(await readSource(r, ["/", "payments"], "queue"), "queue") as ObjectSourcePart;
    expect(small).not.toHaveProperty("truncated");
    const text = "text" in small ? small.text : "";
    expect(text).toBe(JSON.stringify(JSON.parse(text)));
    expect(JSON.parse(text).arguments).toEqual({ deep });
    answerQueue(stub, "payments", { ...SAMPLE_BODIES.queue, arguments: { long: "x".repeat(1_000_000) } });
    const long = byId(await readSource(r, ["/", "payments"], "queue"), "queue") as ObjectSourcePart;
    expect("text" in long && long.text).toHaveLength(1_000_000);
    expect(long).toMatchObject({
      truncated: { limit: 1_000_000, reason: "the source read was bounded at 1,000,000 characters by its caller" },
    });
  });

  test("the caller's character bound cuts a part and marks it", async () => {
    const { stub, readers: r } = readers();
    answerQueue(stub, "payments", SAMPLE_BODIES.queue);
    const document = await readSource(r, ["/", "payments"], "queue", 40);
    const queue = document.parts[0];
    expect("text" in queue && queue.text.length).toBe(40);
    expect("truncated" in queue && queue.truncated?.limit).toBe(40);
  });
});

describe("a stream's detail", () => {
  test("its Summary asks for no figure a stream never has: consumer capacity and message bytes", async () => {
    const { stub, readers: r } = readers();
    answerQueue(stub, "log", captured["4.3.6"].log);
    expect(textOf((await readSource(r, ["/", "log"], "stream")).parts[0])).toMatchObject({
      messages: 6,
      publish_per_second: 0,
      memory_bytes: 9120,
      not_published: ["deliver_per_second", "acknowledge_per_second"],
    });
  });

  test("Summary with the stream's note, Stream, Bindings and Consumers; no Messages, no Access, no tracking GET", async () => {
    const { stub, readers: r } = readers();
    answerQueue(stub, "st-orders", {
      ...SAMPLE_BODIES.queue,
      type: "stream",
      arguments: { "x-queue-type": "stream", "x-max-age": "7D", "x-max-length-bytes": 1_000_000 },
      readers: { [SAMPLE_NODE]: 0 },
    });
    const document = await readSource(r, ["/", "st-orders"], "stream");
    expect(document.parts.map((p) => p.label)).toEqual([
      "Summary (sampled at 2026-10-12T09:30:00.000Z)",
      "Stream",
      "Bindings",
      "Consumers",
    ]);
    expect(textOf(document.parts[1]).arguments).toEqual({
      "x-queue-type": "stream",
      "x-max-age": "7D",
      "x-max-length-bytes": 1_000_000,
    });
    expect(textOf(document.parts[0]).note).toBe(
      "A stream's message count is sampled every 5 seconds and can include compressed batches that no AMQP reader receives.",
    );
    expect(stub.keys().some((k) => k.endsWith("/tracking") || k === "GET /api/extensions")).toBe(false);
  });
});

describe("an exchange's detail", () => {
  test("the destination bindings GET starts only after the source bindings GET ended", async () => {
    const { stub, deadlines, readers: r } = readers();
    stub.answer("GET /api/exchanges/%2F/ex-topic", jsonOk(SAMPLE_BODIES.exchange));
    let sourceStarted = false;
    stub.answer(
      "GET /api/exchanges/%2F/ex-topic/bindings/source",
      hangUntilAbort(() => {
        sourceStarted = true;
      }),
    );
    stub.answer("GET /api/exchanges/%2F/ex-topic/bindings/destination", jsonOk([]));
    const pending = readSource(r, ["/", "ex-topic"], "exchange").catch((error: unknown) => error);
    await Bun.sleep(0);
    expect(sourceStarted).toBe(true);
    expect(stub.keys().some((k) => k.endsWith("/destination"))).toBe(false);
    deadlines.fire(1);
    expect(await pending).toBeInstanceOf(Error);
  });

  test("Exchange and both bindings parts; a super stream's partitions in their order", async () => {
    const { stub, readers: r } = readers();
    stub.answer(
      "GET /api/exchanges/%2F/st-invoices",
      jsonOk({ ...SAMPLE_BODIES.exchange, name: "st-invoices", type: "direct", arguments: { "x-super-stream": true } }),
    );
    stub.answer(
      "GET /api/exchanges/%2F/st-invoices/bindings/source",
      jsonOk(SAMPLE_BODIES["exchange-bindings-source"]),
    );
    stub.answer(
      "GET /api/exchanges/%2F/st-invoices/bindings/destination",
      jsonOk(SAMPLE_BODIES["exchange-bindings-destination"]),
    );
    const document = await readSource(r, ["/", "st-invoices"], "exchange");
    expect(document.parts.map((p) => [p.id, p.label])).toEqual([
      ["exchange", "Exchange"],
      ["bindings-source", "Bindings (as source)"],
      ["bindings-destination", "Bindings (as destination)"],
      ["partitions", "Super stream partitions"],
    ]);
    expect(textOf(document.parts[3])).toEqual([
      { order: 0, stream: "st-invoices-0", routing_key: "0" },
      { order: 1, stream: "st-invoices-1", routing_key: "1" },
    ]);
    expect(JSON.stringify(document)).not.toContain("admin-marker");
  });

  test("an exchange, its policy and its bindings with names past 255 bytes refuse nothing", async () => {
    const long = "e".repeat(300);
    const { stub, readers: r } = readers();
    stub.answer(`GET /api/exchanges/%2F/${long}`, jsonOk({ ...SAMPLE_BODIES.exchange, name: long, policy: long }));
    const binding = { source: long, vhost: "/", destination: long, destination_type: "exchange", arguments: {} };
    for (const end of ["source", "destination"])
      stub.answer(`GET /api/exchanges/%2F/${long}/bindings/${end}`, jsonOk([{ ...binding, routing_key: long }]));
    const document = await readSource(r, ["/", long], "exchange");
    expect(textOf(byId(document, "exchange") as ObjectSourcePart)).toMatchObject({ policy: long });
    expect(textOf(byId(document, "bindings-source") as ObjectSourcePart)).toMatchObject([{ destination: long }]);
    expect(textOf(byId(document, "bindings-destination") as ObjectSourcePart)).toMatchObject([{ source: long }]);
  });

  test("the default exchange is read as amq.default", async () => {
    const { stub, readers: r } = readers();
    stub.answer("GET /api/exchanges/%2F/amq.default", jsonOk({ ...SAMPLE_BODIES.exchange, name: "", type: "direct" }));
    stub.answer("GET /api/exchanges/%2F/amq.default/bindings/source", jsonOk([]));
    stub.answer("GET /api/exchanges/%2F/amq.default/bindings/destination", jsonOk([]));
    const document = await readSource(r, ["/", ""], "exchange");
    expect(document.path).toEqual(["/", ""]);
    expect(stub.unanswered).toEqual([]);
  });
});

describe("refusals before any GET", () => {
  test("an undeclared kind and a path of another shape", async () => {
    const { stub, readers: r } = readers();
    await expect(readSource(r, ["/", "x"], "binding")).rejects.toThrow('RabbitMQ declares no object kind "binding".');
    await expect(readSource(r, ["x"], "queue")).rejects.toBeInstanceOf(QueryError);
    expect(stub.requests).toHaveLength(0);
  });
});
