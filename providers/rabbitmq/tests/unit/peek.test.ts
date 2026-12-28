/**
 * A peek at a classic or quorum queue's messages, through the served record as Studio's host calls it: what each step
 * of its gate refuses and what had been sent by then, the one POST it sends, the rows it answers from what three real
 * brokers answered (tests/fixtures/queue-peeks.json), and that nothing cuts a peek once it is sent.
 */
import { describe, expect, test } from "bun:test";
import type { ProviderImpl } from "@libredb/provider-sdk/calls";
import type { TextRequest } from "@libredb/provider-sdk/net";
import {
  managementStatusError,
  PEEK_CANCELLED_BEFORE_SENT,
  PEEK_CANCELLED,
  PEEK_EMPTY,
  PEEK_LIMIT_RANGE,
  PEEK_OFF,
  PEEK_READ_ONLY,
  PEEK_UNREADABLE,
  PEEK_LEFT_TO_FINISH,
  peekAccessRefused,
  peekOfDelayedRetry,
  peekOfExclusive,
  peekOfOtherType,
  peekOfQuorum,
  peekOfSingleActiveConsumer,
  peekOfStream,
  peekOfUnavailable,
  peekOfZeroDeliveryLimit,
  peekTooLarge,
  PROVIDER_CLOSED,
  READ_CANCELLED_BEFORE_START,
  unknownRequestKey,
} from "../../src/errors";
import { RABBITMQ_BINDINGS_ANSWER_BYTES, RABBITMQ_PEEK_ANSWER_MS } from "../../src/limits";
import { type PeekPolicy, requirePeekAllowed } from "../../src/peek-policy";
import { rabbitmqProviderImpl } from "../../src/provider";
import peeks from "../fixtures/queue-peeks.json" with { type: "json" };
import {
  createManagementStub,
  hangUntilAbort,
  jsonOk,
  manualDeadlines,
  requestKey,
  type StubAnswer,
} from "../helpers/management-stub";
import {
  AGENT_METADATA,
  AGENT_STATEMENTS,
  answered,
  callContext,
  EDITOR,
  type Opening,
  openContext,
  readOnly,
  refusalOf,
  rejection,
  served,
} from "../helpers/served";

type Version = "4.2.9" | "4.3.6" | "4.4.1";
interface Captured {
  readonly method: string;
  readonly path: string;
  readonly request?: unknown;
  readonly status: number;
  readonly text: string;
}
const VERSIONS = ["4.2.9", "4.3.6", "4.4.1"] as const;
const FLAGS = "GET /api/feature-flags?columns=name,state";
const checkOf = (queue: string) =>
  `GET /api/queues/shop/${queue}?columns=type,state,exclusive,arguments,effective_policy_definition&disable_stats=true`;
const exchangeOf = (name: string) => `GET /api/exchanges/shop/${name}`;
/** The answer of 4.2 and 4.3 to a missing object, and 4.4's to one and to a virtual host the user may not use. */
const NOT_FOUND = [
  ["4.2 and 4.3", { status: 404, body: '{"error":"Object Not Found","reason":"Not Found"}' }],
  ["4.4", { status: 404, body: '{"error":"not_found","reason":"Not Found"}' }],
] as const;
const takeOf = (queue: string) => `POST /api/queues/shop/${queue}/get`;
/** The POST's body for `limit` messages. */
const asked = (count: number) => ({
  count,
  ackmode: "ack_requeue_true",
  encoding: "base64",
  truncate: 262_144,
});

/** The broker of `version` as it was captured: a POST answers what the broker answered to the very same body. */
function brokerOf(version: Version): ReturnType<typeof createManagementStub> {
  const stub = createManagementStub({
    "GET /api/whoami": jsonOk({ name: "reader", tags: ["management"] }),
    "GET /api/overview?columns=rabbitmq_version,product_name": jsonOk({
      rabbitmq_version: version,
      product_name: "RabbitMQ",
    }),
  });
  const taken = new Map<string, Captured[]>();
  for (const answer of peeks[version] as readonly Captured[]) {
    const key = requestKey({ method: answer.method as "GET", url: `http://broker${answer.path}` });
    if (answer.method === "GET") stub.answer(key, { status: answer.status, body: answer.text });
    else taken.set(key, [...(taken.get(key) ?? []), answer]);
  }
  for (const [key, answers] of taken) {
    stub.answer(key, async (request) => {
      const found = answers.find((answer) => Bun.deepEquals(answer.request, JSON.parse(request.body ?? "null")));
      if (found === undefined) throw new Error(`no captured answer of ${key} to ${request.body}`);
      return { status: found.status, body: found.text };
    });
  }
  return stub;
}

/** A session on the broker of `version`, whose connection allows a peek unless `opening` says otherwise. */
async function opened(
  version: Version = "4.4.1",
  opening: Opening = {},
  answers: Readonly<Record<string, StubAnswer | ((request: TextRequest) => Promise<StubAnswer>)>> = {},
) {
  const stub = brokerOf(version);
  for (const [key, answer] of Object.entries(answers)) stub.answer(key, answer);
  const deadlines = manualDeadlines();
  const record = served(
    rabbitmqProviderImpl({
      managementTransport: stub.factory,
      deadlineSignal: deadlines.factory,
    }) as ProviderImpl<unknown>,
  );
  const { connection, ...rest } = opening;
  const { handle } = await record.open(
    openContext({ connection: { amqpPort: "", brokerOperations: "peek", ...connection }, ...rest }),
  );
  const sent = stub.requests.length;
  const execute = (request: Record<string, unknown>, runId?: string) =>
    record.console.execute(
      handle,
      {
        statement: JSON.stringify(request),
        page: { unlimited: true },
        ...(runId === undefined ? {} : { runId }),
      },
      callContext(),
    );
  return {
    stub,
    record,
    handle,
    deadlines,
    execute,
    peek: (queue: string, limit?: number, runId?: string) =>
      execute({ vhost: "shop", queue, peek: true, ...(limit === undefined ? {} : { limit }) }, runId),
    keys: () => stub.keys().slice(sent),
    bodies: () => stub.requests.filter((request) => request.method === "POST").map((request) => request.body),
  };
}

const messages = (warnings: readonly { readonly message: string }[] | undefined) =>
  (warnings ?? []).map((warning) => warning.message);

describe("the gate of a peek", () => {
  test.each([["a connection saved without the field"], ["a connection set to off"]])(
    "%s refuses it, names the setting and sends nothing",
    async (which) => {
      const brokerOperations = which.endsWith("off") ? "off" : undefined;
      const { peek, keys } = await opened("4.4.1", { connection: { brokerOperations } });
      expect(refusalOf(await rejection(peek("orders")))).toEqual({
        kind: "refused-before-send",
        outcome: "not-sent",
        message: PEEK_OFF,
      });
      expect(PEEK_OFF).toContain("Broker operations");
      expect(keys()).toEqual([]);
    },
  );

  test.each([["PEEK"], [""], [undefined], [null], [true]])(
    "the gate allows the one word peek: %p handed on unread is refused as off",
    (operations) => {
      const policy = { operations, readOnly: false } as unknown as PeekPolicy;
      expect(() => requirePeekAllowed(policy)).toThrow(PEEK_OFF);
    },
  );

  test("a read-only connection refuses it and sends nothing, whatever its Broker operations", async () => {
    const { peek, keys } = await opened("4.4.1", { policy: { ...EDITOR, refuseWrites: true } });
    expect(refusalOf(await rejection(peek("orders")))).toEqual({
      kind: "refused-before-send",
      outcome: "not-sent",
      message: PEEK_READ_ONLY,
    });
    expect(keys()).toEqual([]);
  });

  test("a read-only connection set to off is told of the setting", async () => {
    const { peek } = await opened("4.4.1", {
      connection: { brokerOperations: "off" },
      policy: { ...EDITOR, refuseWrites: true },
    });
    expect(refusalOf(await rejection(peek("orders"))).message).toBe(PEEK_OFF);
  });

  test.each([
    ["events", peekOfStream("shop", "events")],
    ["one-at-a-time", peekOfSingleActiveConsumer("one-at-a-time")],
    ["one-at-a-time.classic", peekOfSingleActiveConsumer("one-at-a-time.classic")],
    ["retry", peekOfDelayedRetry("retry")],
    ["retry.policy", peekOfDelayedRetry("retry.policy")],
    ["mine", peekOfExclusive("mine")],
  ])("%s is refused by what the broker says of it, and no message is asked for", async (queue, sentence) => {
    const { peek, keys } = await opened();
    expect(refusalOf(await rejection(peek(queue)))).toEqual({
      kind: "refused-before-send",
      outcome: "not-sent",
      message: sentence,
    });
    expect(keys()).toEqual([checkOf(queue)]);
  });

  test.each([
    [{ arguments: { "x-delivery-limit": 0 } }],
    [{ arguments: { "x-delivery-limit": 5 }, effective_policy_definition: { "delivery-limit": 0 } }],
  ])("a quorum queue with a delivery limit of 0 is refused, by its argument or a policy: %j", async (said) => {
    const { peek, keys } = await opened(
      "4.4.1",
      {},
      { [checkOf("orders.quorum")]: jsonOk({ type: "quorum", exclusive: false, ...said }) },
    );
    expect(refusalOf(await rejection(peek("orders.quorum")))).toEqual({
      kind: "refused-before-send",
      outcome: "not-sent",
      message: peekOfZeroDeliveryLimit("orders.quorum"),
    });
    expect(keys()).toEqual([checkOf("orders.quorum")]);
  });

  test.each(["minority", "down"])(
    "a quorum queue the broker calls %s is refused, since its peek would hang until Studio cuts it",
    async (state) => {
      const { peek, keys } = await opened(
        "4.4.1",
        {},
        { [checkOf("orders.quorum")]: jsonOk({ type: "quorum", state, exclusive: false, arguments: {} }) },
      );
      expect(refusalOf(await rejection(peek("orders.quorum")))).toEqual({
        kind: "refused-before-send",
        outcome: "not-sent",
        message: peekOfUnavailable("orders.quorum"),
      });
      expect(keys()).toEqual([checkOf("orders.quorum")]);
    },
  );

  test.each(NOT_FOUND)(
    "%s: a name only an exchange has is refused as one, and no message is asked for",
    async (_v, gone) => {
      const { peek, keys } = await opened(
        "4.4.1",
        {},
        {
          [checkOf("events.in")]: gone,
          [exchangeOf("events.in")]: jsonOk({
            name: "events.in",
            vhost: "shop",
            type: "topic",
            durable: true,
            auto_delete: false,
            internal: false,
            arguments: {},
          }),
        },
      );
      expect(refusalOf(await rejection(peek("events.in")))).toEqual({
        kind: "refused-before-send",
        outcome: "not-sent",
        message:
          '"events.in" is an exchange of virtual host "shop", not a queue; Studio peeks at classic and quorum queues only. No message was asked for.',
      });
      expect(keys()).toEqual([checkOf("events.in"), exchangeOf("events.in")]);
    },
  );

  test("a peek stopped while the exchange route is answering says that no message was asked for", async () => {
    let started = () => {};
    const waiting = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { peek, record, handle, bodies } = await opened(
      "4.4.1",
      {},
      { [checkOf("events.in")]: NOT_FOUND[1][1], [exchangeOf("events.in")]: hangUntilAbort(() => started()) },
    );
    const pending = peek("events.in", undefined, "q-exchange");
    await waiting;
    await record.console.cancel?.(handle, { runId: "q-exchange" }, callContext());
    expect(refusalOf(await rejection(pending))).toEqual({ kind: "cancelled", message: PEEK_CANCELLED_BEFORE_SENT });
    expect(bodies()).toEqual([]);
  });

  test("a type Studio does not know is refused, and its word is not quoted", async () => {
    const { peek, keys } = await opened(
      "4.4.1",
      {},
      { [checkOf("orders")]: jsonOk({ type: "<jms>", exclusive: false, arguments: {} }) },
    );
    expect(refusalOf(await rejection(peek("orders")))).toEqual({
      kind: "refused-before-send",
      outcome: "not-sent",
      message: peekOfOtherType("orders"),
    });
    expect(peekOfOtherType("orders")).not.toContain("jms");
    expect(keys()).toEqual([checkOf("orders")]);
  });

  test.each(["4.2.9", "4.3.6"] as const)(
    "%s: a quorum queue is refused, since a peek there can lose its messages",
    async (version) => {
      const { peek, keys } = await opened(version);
      expect(refusalOf(await rejection(peek("orders.quorum")))).toEqual({
        kind: "refused-before-send",
        outcome: "not-sent",
        message: peekOfQuorum("orders.quorum"),
      });
      expect(keys()).toEqual([checkOf("orders.quorum"), FLAGS]);
    },
  );

  test("a quorum queue is refused while a node of the cluster is older, or its feature flags are not enabled", async () => {
    for (const state of ["disabled", "unavailable", "state_changing"]) {
      const { peek, bodies } = await opened("4.4.1", {}, { [FLAGS]: jsonOk([{ name: "rabbitmq_4.4.0", state }]) });
      expect(refusalOf(await rejection(peek("orders.quorum"))).message).toBe(peekOfQuorum("orders.quorum"));
      expect(bodies()).toEqual([]);
    }
  });

  test("a quorum queue that delays a failed message alone, or none, is peeked at", async () => {
    const failed = await opened("4.4.1", {}, { [takeOf("retry.failed")]: { status: 200, body: "[]" } });
    await failed.peek("retry.failed");
    expect(failed.keys()).toEqual([checkOf("retry.failed"), FLAGS, takeOf("retry.failed")]);
    const none = await opened(
      "4.4.1",
      {},
      {
        [checkOf("retry")]: jsonOk({
          type: "quorum",
          state: "running",
          exclusive: false,
          arguments: { "x-delayed-retry-type": "disabled" },
          effective_policy_definition: { "delayed-retry-type": "disabled" },
        }),
        [takeOf("retry")]: { status: 200, body: "[]" },
      },
    );
    await none.peek("retry");
    expect(none.keys()).toEqual([checkOf("retry"), FLAGS, takeOf("retry")]);
  });

  test("agent mode and MCP refuse it always, whatever the connection allows, and send nothing", async () => {
    const { record, handle, keys } = await opened("4.4.1", { policy: AGENT_STATEMENTS });
    const statement = '{"vhost": "shop", "queue": "orders", "peek": true}';
    const read = refusalOf(await rejection(readOnly(record, handle, statement)));
    expect(read).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
    expect(read.message).toStartWith(unknownRequestKey("queue"));
    expect(keys()).toEqual([]);
  });
});

test("an agent-mode session sent no statements refuses it as it refuses every editor read", async () => {
  const { peek, keys } = await opened("4.4.1", { policy: AGENT_METADATA });
  expect(refusalOf(await rejection(peek("orders")))).toMatchObject({
    kind: "refused-before-send",
    outcome: "not-sent",
  });
  expect(keys()).toEqual([]);
});

describe("the one POST", () => {
  test.each([
    [undefined, 10],
    [1, 1],
    [32, 32],
  ])("limit %p asks for %i messages, their bodies cut at 262,144 bytes, and for nothing else", async (limit, count) => {
    const { peek, bodies, keys } = await opened("4.4.1", {}, { [takeOf("orders")]: { status: 200, body: "[]" } });
    await peek("orders", limit);
    expect(keys()).toEqual([checkOf("orders"), takeOf("orders")]);
    expect(bodies()).toEqual([JSON.stringify(asked(count))]);
  });

  test("a limit past 32 sends nothing: a 4.4 quorum queue counts a failed delivery from the 34th message on", async () => {
    const { peek, keys } = await opened();
    for (const limit of [33, 50]) {
      expect(refusalOf(await rejection(peek("orders", limit))).message).toBe(PEEK_LIMIT_RANGE);
    }
    expect(PEEK_LIMIT_RANGE).toContain("from 1 to 32");
    expect(keys()).toEqual([]);
  });
});

describe("the rows of a peek", () => {
  test.each(VERSIONS)(
    "%s: a classic queue's messages, from its head, each body read by what it is",
    async (version) => {
      const { peek } = await opened(version);
      const { fields, rows, rowCount, warnings, boundApplied } = await answered(await peek("orders"));
      expect(fields).toEqual([
        "timestamp",
        "exchange",
        "routing_key",
        "redelivered",
        "death_reason",
        "death_queue",
        "death_count",
        "first_died_at",
        "headers",
        "properties",
        "payload",
        "payload_encoding",
        "payload_bytes",
      ]);
      expect(rowCount).toBe(4);
      expect(rows[0]).toEqual({
        timestamp: new Date(1_790_000_000_000).toISOString(),
        exchange: "",
        routing_key: "orders",
        redelivered: false,
        death_reason: null,
        death_queue: null,
        death_count: null,
        first_died_at: null,
        headers: { attempt: 1, tenant: "acme" },
        properties: { content_type: "application/json", delivery_mode: 2, message_id: "m-1" },
        payload: { id: 1, total: "9007199254740993" },
        payload_encoding: "json",
        payload_bytes: 36,
      });
      expect(rows.slice(1).map((row) => [row.payload, row.payload_encoding, row.payload_bytes, row.headers])).toEqual([
        ["merhaba ğüş", "text", 14, {}],
        ["//5B (3 bytes)", "base64", 3, {}],
        ["", "text", 0, {}],
      ]);
      expect(rows[1]).toMatchObject({ timestamp: null, properties: { content_type: "text/plain" } });
      expect(warnings).toEqual([]);
      expect(boundApplied).toBeUndefined();
    },
  );

  test("a quorum queue on 4.4.1, and what a second peek says of the first", async () => {
    const { peek, keys } = await opened();
    const { rows } = await answered(await peek("orders.quorum"));
    expect(rows.map((row) => [row.payload, row.redelivered])).toEqual([
      ["q-1", false],
      ["q-2", false],
    ]);
    expect(keys()).toEqual([checkOf("orders.quorum"), FLAGS, takeOf("orders.quorum")]);
    const again = await answered(await (await opened()).peek("orders", 2));
    expect(again.rows.map((row) => row.redelivered)).toEqual([true, true]);
  });

  test("messages behind the last row are counted, and the advice to raise the limit is given only where it can be", async () => {
    const two = await answered(await (await opened()).peek("orders", 2));
    expect(messages(two.warnings)).toEqual([
      '2 more messages are ready behind these 2: raise "limit", at most 32, to see more.',
    ]);
    expect(two.boundApplied).toBe(true);
    const message = (behind: number) => ({
      payload_bytes: 1,
      redelivered: false,
      exchange: "",
      routing_key: "orders",
      message_count: behind,
      properties: [],
      payload: "eA==",
      payload_encoding: "base64",
    });
    const full = await opened(
      "4.4.1",
      {},
      { [takeOf("orders")]: jsonOk(Array.from({ length: 32 }, (_, index) => message(1_231 - index))) },
    );
    const most = await answered(await full.peek("orders", 32));
    expect(messages(most.warnings)).toEqual(["1,200 more messages are ready behind these 32, the most a peek shows."]);
    // The broker stops at 64 MiB of bodies: more than it answered is not to be had by a larger limit.
    const heavy = await opened("4.4.1", {}, { [takeOf("orders")]: jsonOk([message(9), message(8)]) });
    expect(messages((await answered(await heavy.peek("orders", 10))).warnings)).toEqual([
      "8 more messages are ready behind these 2; the broker answered fewer than the 10 asked for.",
    ]);
    const one = await opened("4.4.1", {}, { [takeOf("orders")]: jsonOk([message(1)]) });
    expect(messages((await answered(await one.peek("orders", 1))).warnings)).toEqual([
      '1 more message is ready behind this one: raise "limit", at most 32, to see more.',
    ]);
  });

  test("an empty answer says it is of the ready messages alone", async () => {
    const { peek } = await opened();
    const { rows, warnings, boundApplied } = await answered(await peek("empty"));
    expect(rows).toEqual([]);
    expect(messages(warnings)).toEqual([PEEK_EMPTY]);
    expect(PEEK_EMPTY).toContain("unacknowledged");
    expect(boundApplied).toBeUndefined();
  });

  test.each(VERSIONS)(
    "%s: headers JSON carries badly keep every digit and every name, and nest to depth 8",
    async (version) => {
      const { peek } = await opened(version);
      const { rows, warnings } = await answered(await peek("hostile"));
      const headers = rows[0]?.headers as Record<string, unknown>;
      expect(Object.hasOwn(headers, "__proto__")).toBe(true);
      expect(Object.entries(headers).filter(([name]) => name !== "deep")).toEqual([
        ["", "empty"],
        ["__proto__", "p"],
        ["at", 1_790_000_000],
        ["big", "9007199254740993"],
        ["list", [1, "two"]],
        ["none", "undefined"],
        ["raw", "Not UTF-8, base64 is: //5B"],
      ]);
      expect(JSON.stringify(headers.deep)).toBe(`${'{"n":'.repeat(7)}"[nested deeper than 8 levels]"${"}".repeat(7)}`);
      expect(rows[0]?.timestamp).toBe("9223372036854775807");
      expect(messages(warnings)).toEqual([
        "1 timestamp is outside the range a date can show and is shown as seconds since the epoch.",
      ]);
    },
  );

  test.each(VERSIONS)(
    "%s: a message published over AMQP 1.0 is labelled as a stream read labels it",
    async (version) => {
      const { peek } = await opened(version);
      const { rows, warnings } = await answered(await peek("amqp10.classic"));
      expect(rows.map((row) => [row.payload_encoding, row.properties, row.headers])).toEqual([
        ["amqp-1.0", { type: "amqp-1.0" }, {}],
        ["text", { message_id: "m-10" }, { tenant: "acme" }],
      ]);
      expect(messages(warnings)).toEqual(["1 message was published over AMQP 1.0; Studio shows their encoded bytes."]);
    },
  );

  test("a body past what was asked for shows its first bytes, cut between two characters, and its full size", async () => {
    const text = "€".repeat(150_000);
    const { peek } = await opened(
      "4.4.1",
      {},
      {
        [takeOf("orders")]: async (request) => {
          const { truncate } = JSON.parse(request.body ?? "") as { truncate: number };
          return jsonOk([
            {
              payload_bytes: 450_000,
              redelivered: false,
              exchange: "",
              routing_key: "orders",
              message_count: 0,
              properties: [],
              payload: Buffer.from(text).subarray(0, truncate).toString("base64"),
              payload_encoding: "base64",
            },
          ]);
        },
      },
    );
    const { rows, warnings } = await answered(await peek("orders"));
    expect(rows[0]).toMatchObject({ payload_encoding: "text", payload_bytes: 450_000 });
    expect(rows[0]?.payload).toBe("€".repeat(65_536));
    expect(messages(warnings)).toEqual([
      "1 cell was cut at 65,536 characters.",
      "1 payload longer than 262,144 bytes shows its first bytes only; payload_bytes has the full size.",
    ]);
  });

  test("a properties cell past its bound ends at the last property that fits, and is counted", async () => {
    const answer = {
      payload_bytes: 0,
      redelivered: false,
      exchange: "",
      routing_key: "orders",
      message_count: 0,
      properties: { content_type: "text/plain", correlation_id: "c".repeat(70_000), type: "order" },
      payload: "",
      payload_encoding: "base64",
    };
    const { peek } = await opened("4.4.1", {}, { [takeOf("orders")]: jsonOk([answer]) });
    const { rows, warnings } = await answered(await peek("orders"));
    expect(rows[0]?.properties).toEqual({ content_type: "text/plain" });
    expect(messages(warnings)).toEqual(["1 cell was cut at 65,536 characters."]);
  });

  test("a header's name counts toward the bound of its cell", async () => {
    const answer = {
      payload_bytes: 0,
      redelivered: false,
      exchange: "",
      routing_key: "orders",
      message_count: 0,
      properties: { headers: { a: 1, ["n".repeat(70_000)]: 2 } },
      payload: "",
      payload_encoding: "base64",
    };
    const { peek } = await opened("4.4.1", {}, { [takeOf("orders")]: jsonOk([answer]) });
    expect((await answered(await peek("orders"))).rows[0]?.headers).toEqual({ a: 1 });
  });

  test("a headers cell past its bound ends at the last header that fits, and is counted", async () => {
    const { peek } = await opened(
      "4.4.1",
      {},
      {
        [takeOf("orders")]: jsonOk([
          {
            payload_bytes: 0,
            redelivered: false,
            exchange: "",
            routing_key: "orders",
            message_count: 0,
            properties: { headers: { a: "x".repeat(40_000), b: "y".repeat(40_000), c: "z" } },
            payload: "",
            payload_encoding: "base64",
          },
        ]),
      },
    );
    const { rows, warnings } = await answered(await peek("orders"));
    expect(Object.keys(rows[0]?.headers as object)).toEqual(["a"]);
    expect(messages(warnings)).toEqual(["1 cell was cut at 65,536 characters."]);
  });
});

describe("why a message was dead-lettered", () => {
  const DEATH = ["death_reason", "death_queue", "death_count", "first_died_at"];
  const deathOf = (row: Record<string, unknown>) => DEATH.map((column) => row[column]);
  const NEVER = [null, null, null, null];
  /** The death columns of one message with `headers`, and the page's warnings. */
  const withHeaders = async (headers: Record<string, unknown>) => {
    const message = {
      payload_bytes: 0,
      redelivered: false,
      exchange: "",
      routing_key: "orders",
      message_count: 0,
      properties: { headers },
      payload: "",
      payload_encoding: "base64",
    };
    const { peek } = await opened("4.4.1", {}, { [takeOf("orders")]: jsonOk([message]) });
    const { rows, warnings } = await answered(await peek("orders"));
    return { death: deathOf(rows[0] ?? {}), headers: rows[0]?.headers, warnings: messages(warnings) };
  };

  test("the four columns stand before the headers, which stay whole", async () => {
    const { peek } = await opened();
    const { fields, rows } = await answered(await peek("classic.dlq"));
    const at = fields.indexOf("headers");
    expect(fields.slice(at - 4, at)).toEqual(DEATH);
    expect(rows[0]?.headers).toHaveProperty("x-death");
  });

  // A quorum queue is peeked at from 4.4 on, and a delivery limit is a quorum queue's.
  test.each([
    ["4.2.9", "classic"],
    ["4.3.6", "classic"],
    ["4.4.1", "classic"],
    ["4.4.1", "quorum"],
  ] as const)("%s: each cause is read from the last death, %s", async (version, type) => {
    const { peek } = await opened(version);
    const { rows } = await answered(await peek(`${type}.dlq`));
    const instant = expect.stringMatching(/^2026-12-\d\dT\d\d:\d\d:\d\d\.000Z$/);
    expect(rows.map(deathOf)).toEqual([
      ["expired", `${type}.ttl`, 1, instant],
      ["rejected", `${type}.rejected`, 1, instant],
      ["maxlen", `${type}.full`, 1, instant],
      ...(type === "quorum" ? [["delivery_limit", "quorum.limited", 1, instant]] : []),
      // It expired in one queue and was rejected in the next.
      ["rejected", `${type}.hop`, 1, instant],
      NEVER,
    ]);
  });

  test.each([
    ["4.2.9", "classic"],
    ["4.3.6", "classic"],
    ["4.4.1", "classic"],
    ["4.4.1", "quorum"],
  ] as const)("%s: a message that died twice in one queue says so, with the first time, %s", async (version, type) => {
    const { peek } = await opened(version);
    const { rows } = await answered(await peek(`${type}.again`));
    const headers = rows[0]?.headers as { "x-death": { time: number }[] } | undefined;
    const [last, before] = headers?.["x-death"] ?? [];
    expect(deathOf(rows[0] ?? {})).toEqual([
      "expired",
      `${type}.first`,
      2,
      new Date(Number(last?.time) * 1_000).toISOString(),
    ]);
    // It died there again after the queue that follows in the header, so its time is not of that last death.
    expect(Number(last?.time)).toBeLessThanOrEqual(Number(before?.time));
  });

  test("a word the package does not know is shown as the broker sent it", async () => {
    const entry = { reason: "a-later-reason", queue: "orders", count: 4, time: 0 };
    expect((await withHeaders({ "x-death": [entry] })).death).toEqual([
      "a-later-reason",
      "orders",
      4,
      "1970-01-01T00:00:00.000Z",
    ]);
  });

  test.each([
    ["no list", "mine"],
    ["an empty list", []],
    ["a list of other values", [1, "two"]],
    ["a list of lists", [[]]],
    ["a list of nothing", [null]],
    ["a table named as a list's first entry", { 0: { reason: "expired", queue: "orders", count: 1, time: 0 } }],
    ["null", null],
    ["an entry with no value of the right type", [{ reason: 1, queue: {}, count: "3", time: "soon" }]],
    ["a count and a time no message has", [{ count: -1, time: 1.5 }]],
  ])("a publisher's own x-death of another shape is no death and fails no row: %s", async (_what, death) => {
    const { headers, ...read } = await withHeaders({ "x-death": death });
    expect(read).toEqual({ death: NEVER, warnings: [] });
    expect(headers).toEqual({ "x-death": death });
  });

  test("what is of the right type in an entry is shown beside what is not", async () => {
    const { death } = await withHeaders({ "x-death": [{ reason: "expired", queue: 7, count: 3 }] });
    expect(death).toEqual(["expired", null, 3, null]);
  });

  test("a text cell that nests too deep for the results grid is shown as base64, as a payload is", async () => {
    // Studio's row detail reads a text that parses as JSON back as JSON, with no bound on its depth.
    const deep = `${"[".repeat(5_000)}${"]".repeat(5_000)}`;
    const shown = `${Buffer.from(deep).toString("base64")} (10000 bytes)`;
    const message = {
      payload_bytes: 0,
      redelivered: false,
      exchange: deep,
      routing_key: deep,
      message_count: 0,
      properties: { headers: { "x-death": [{ reason: deep, queue: deep, count: 1, time: 0 }] } },
      payload: "",
      payload_encoding: "base64",
    };
    const { peek } = await opened("4.4.1", {}, { [takeOf("orders")]: jsonOk([message]) });
    const { rows, warnings } = await answered(await peek("orders"));
    expect(rows[0]).toMatchObject({
      exchange: shown,
      routing_key: shown,
      death_reason: shown,
      death_queue: shown,
    });
    expect(messages(warnings)).toEqual(["4 cells nest deeper than 64 levels and are shown as base64."]);
  });

  test("the base64 form states a deep text's bytes, not its characters", async () => {
    const deep = `${"[".repeat(65)}"\u00e9"${"]".repeat(65)}`;
    const { death } = await withHeaders({ "x-death": [{ reason: "expired", queue: deep, count: 1, time: 0 }] });
    expect(death[1]).toBe(`${Buffer.from(deep).toString("base64")} (134 bytes)`);
  });

  test("a text cell that looks like JSON and is not deep stays as it was sent", async () => {
    const key = `${"[".repeat(64)}${"]".repeat(64)}`;
    expect((await withHeaders({ "x-death": [{ reason: key, queue: '{"a": 1}', count: 1, time: 0 }] })).death).toEqual([
      key,
      '{"a": 1}',
      1,
      "1970-01-01T00:00:00.000Z",
    ]);
  });

  test("a queue's and a routing key's text past a cell's bound is cut too", async () => {
    const message = {
      payload_bytes: 0,
      redelivered: false,
      exchange: "",
      routing_key: "k".repeat(70_000),
      message_count: 0,
      properties: { headers: { "x-death": [{ reason: "expired", queue: "q".repeat(70_000), count: 1, time: 0 }] } },
      payload: "",
      payload_encoding: "base64",
    };
    const { peek } = await opened("4.4.1", {}, { [takeOf("orders")]: jsonOk([message]) });
    const { rows } = await answered(await peek("orders"));
    expect(rows[0]).toMatchObject({ routing_key: "k".repeat(65_536), death_queue: "q".repeat(65_536) });
  });

  test("a time no date can hold is its seconds, and a word past a cell's bound is cut, each said in a warning", async () => {
    const { death, warnings } = await withHeaders({
      "x-death": [{ reason: "r".repeat(70_000), queue: "orders", count: 1, time: Number.MAX_SAFE_INTEGER }],
    });
    expect((death[0] as string).length).toBeLessThanOrEqual(65_536);
    expect(death.slice(1)).toEqual(["orders", 1, String(Number.MAX_SAFE_INTEGER)]);
    // The headers cell, which holds the same word, is cut too.
    expect(warnings).toEqual(expect.arrayContaining(["2 cells were cut at 65,536 characters."]));
    expect(warnings).toHaveLength(2);
  });
});

describe("what the broker refuses", () => {
  test.each(VERSIONS)("%s: a message it cannot write is said to be one, with what to do", async (version) => {
    const { peek } = await opened(version);
    expect(refusalOf(await rejection(peek("broken")))).toEqual({ kind: "query", message: PEEK_UNREADABLE });
    expect(PEEK_UNREADABLE).toContain('smaller "limit"');
  });

  test("another server error, as a proxy's, keeps the management API's own sentence", async () => {
    const { peek } = await opened("4.4.1", {}, { [takeOf("orders")]: { status: 502, body: "<html>" } });
    expect(refusalOf(await rejection(peek("orders"))).message).toBe(
      "The management API at 127.0.0.1:15672 answered with a server error (502).",
    );
  });

  test.each(VERSIONS)("%s: a queue this user may not read is named with the permission it needs", async (version) => {
    const { peek } = await opened(version);
    const refusal = refusalOf(await rejection(peek("secret")));
    expect(refusal).toEqual({ kind: "query", message: peekAccessRefused("shop", "secret") });
    expect(refusal.message).not.toContain("ACCESS_REFUSED");
  });

  test("a queue that is gone is the missing-object sentence, at the check and at the peek", async () => {
    // The capture holds no GET of the exchange route: each version answers it as it answers the missing queue.
    const atCheck = await opened("4.4.1", {}, { [exchangeOf("absent")]: NOT_FOUND[1][1] });
    const gone = refusalOf(await rejection(atCheck.peek("absent"))).message;
    expect(gone).toContain('has no queue, stream or exchange "absent"');
    expect(atCheck.bodies()).toEqual([]);
    const atPeek = await opened("4.4.1", {}, { [checkOf("absent")]: jsonOk({ type: "classic", arguments: {} }) });
    expect(refusalOf(await rejection(atPeek.peek("absent")))).toEqual({ kind: "query", message: gone });
    expect(atPeek.keys()).toEqual([checkOf("absent"), takeOf("absent")]);
  });

  test("a queue another connection locked since the check is refused as an exclusive one", async () => {
    const { peek } = await opened("4.4.1", {}, { [checkOf("mine")]: jsonOk({ type: "classic", arguments: {} }) });
    expect(refusalOf(await rejection(peek("mine"))).message).toBe(peekOfExclusive("mine"));
  });

  test("an answer past the byte cap says a smaller limit reads fewer", async () => {
    const { peek } = await opened(
      "4.4.1",
      {},
      { [takeOf("orders")]: { status: 200, body: " ".repeat(RABBITMQ_BINDINGS_ANSWER_BYTES + 1) } },
    );
    expect(refusalOf(await rejection(peek("orders"))).message).toBe(peekTooLarge(RABBITMQ_BINDINGS_ANSWER_BYTES));
  });

  test.each([
    ["no list", {}],
    ["a body in another encoding", [{ payload_encoding: "string" }]],
    [
      "a body longer than was asked for",
      [{ payload: Buffer.alloc(262_145).toString("base64"), payload_bytes: 262_145 }],
    ],
    ["a body shorter than its size", [{ payload: "eA==", payload_bytes: 2 }]],
    ["a count that is no number", [{ message_count: "3" }]],
    ["a timestamp that is no number", [{ properties: { timestamp: "soon" } }]],
  ])("an answer with %s is refused, never shown in part", async (_what, answer) => {
    const whole = {
      payload_bytes: 1,
      redelivered: false,
      exchange: "",
      routing_key: "orders",
      message_count: 0,
      properties: [],
      payload: "eA==",
      payload_encoding: "base64",
    };
    const body = Array.isArray(answer) ? answer.map((message) => ({ ...whole, ...message })) : answer;
    const { peek } = await opened("4.4.1", {}, { [takeOf("orders")]: jsonOk(body) });
    expect(refusalOf(await rejection(peek("orders"))).message).toBe(
      "The broker's answer for the peek is not in the shape Studio reads.",
    );
  });
});

describe("a peek that was sent is never cut", () => {
  /** A broker that holds the POST until `answer` is called, and hands the test its request. */
  function holding() {
    let reached: (request: TextRequest) => void = () => {};
    let answer: (answer: StubAnswer) => void = () => {};
    const sent = new Promise<TextRequest>((resolve) => {
      reached = resolve;
    });
    const held = new Promise<StubAnswer>((resolve) => {
      answer = resolve;
    });
    return {
      sent,
      answer: () => answer({ status: 200, body: "[]" }),
      take: (request: TextRequest) => {
        reached(request);
        return held;
      },
    };
  }

  test("a Stop answers at once and leaves the request to finish", async () => {
    const broker = holding();
    const { peek, record, handle } = await opened("4.4.1", {}, { [takeOf("orders")]: broker.take });
    const pending = peek("orders", undefined, "q-peek");
    const request = await broker.sent;
    expect(await record.console.cancel?.(handle, { runId: "q-peek" }, callContext())).toEqual({ cancelled: true });
    expect(refusalOf(await rejection(pending))).toEqual({ kind: "cancelled", message: PEEK_CANCELLED });
    expect(request.signal.aborted).toBe(false);
    broker.answer();
  });

  test("the read's deadline answers the same way, and the request has a time of its own", async () => {
    const broker = holding();
    const { peek, deadlines } = await opened("4.4.1", {}, { [takeOf("orders")]: broker.take });
    const before = deadlines.asked.length;
    const pending = peek("orders");
    const request = await broker.sent;
    expect(deadlines.asked.slice(before)).toEqual([30_000, RABBITMQ_PEEK_ANSWER_MS]);
    deadlines.fire(before);
    expect(refusalOf(await rejection(pending))).toEqual({
      kind: "timeout",
      message: `The management API at 127.0.0.1:15672 did not answer the peek within 30 s. ${PEEK_LEFT_TO_FINISH}`,
    });
    expect(request.signal.aborted).toBe(false);
    broker.answer();
  });

  test("a peek still waiting for the one before it at its deadline says it asked for no message", async () => {
    const broker = holding();
    const { peek, record, handle, deadlines, bodies } = await opened("4.4.1", {}, { [takeOf("orders")]: broker.take });
    const first = peek("orders", undefined, "q-1");
    await broker.sent;
    await record.console.cancel?.(handle, { runId: "q-1" }, callContext());
    await rejection(first);
    const at = deadlines.asked.length;
    const second = peek("empty");
    await Bun.sleep(0);
    deadlines.fire(at);
    expect(refusalOf(await rejection(second))).toEqual({
      kind: "timeout",
      message: "The peek waited 30 s for an earlier request to finish and asked for no message.",
    });
    expect(bodies()).toHaveLength(1);
    broker.answer();
  });

  test("a peek left to finish holds back no read of the broker", async () => {
    const broker = holding();
    const bindings = "GET /api/bindings/shop?columns=vhost,source,destination,destination_type,routing_key,arguments";
    const { peek, record, handle, execute } = await opened(
      "4.4.1",
      {},
      { [takeOf("orders")]: broker.take, [bindings]: jsonOk([]) },
    );
    const pending = peek("orders", undefined, "q-peek");
    await broker.sent;
    await record.console.cancel?.(handle, { runId: "q-peek" }, callContext());
    await rejection(pending);
    expect((await answered(await execute({ read: "bindings", vhost: "shop" }))).rows).toEqual([]);
    broker.answer();
  });

  test("two sessions' peeks left to finish hold back neither a third's read of the broker nor its peek", async () => {
    let held = 0;
    let reached: () => void = () => {};
    const bothSent = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let answer: (answer: StubAnswer) => void = () => {};
    const answers = new Promise<StubAnswer>((resolve) => {
      answer = resolve;
    });
    const bindings = "GET /api/bindings/shop?columns=vhost,source,destination,destination_type,routing_key,arguments";
    const { record } = await opened(
      "4.4.1",
      {},
      {
        [takeOf("orders")]: () => {
          held += 1;
          if (held === 2) reached();
          return answers;
        },
        [bindings]: jsonOk([]),
      },
    );
    // Sessions of one implementation, so what they share is the process's.
    const session = async () => {
      const { handle } = await record.open(openContext({ connection: { amqpPort: "", brokerOperations: "peek" } }));
      return (request: object) =>
        record.console.execute(
          handle,
          { statement: JSON.stringify(request), page: { unlimited: true }, runId: "q-peek" },
          callContext(),
        );
    };
    const pending = [];
    for (let n = 0; n < 2; n++) {
      // oxlint-disable-next-line no-await-in-loop -- one session after another
      pending.push((await session())({ vhost: "shop", queue: "orders", peek: true }));
    }
    await bothSent;
    const third = await session();
    expect((await answered(await third({ read: "bindings", vhost: "shop" }))).rows).toEqual([]);
    expect((await answered(await third({ vhost: "shop", queue: "empty", peek: true }))).rows).toEqual([]);
    answer({ status: 200, body: "[]" });
    await Promise.all(pending);
  });

  test("a session closed meanwhile answers so, and closes its transport once the peek has finished", async () => {
    const broker = holding();
    const { peek, record, handle, stub } = await opened("4.4.1", {}, { [takeOf("orders")]: broker.take });
    const pending = peek("orders");
    const request = await broker.sent;
    await record.close(handle, callContext());
    expect(refusalOf(await rejection(pending))).toEqual({ kind: "cancelled", message: PROVIDER_CLOSED });
    expect(request.signal.aborted).toBe(false);
    expect(stub.closed()).toBe(0);
    broker.answer();
    await Bun.sleep(0);
    expect(stub.closed()).toBe(1);
  });

  test("a second peek waits for the one left to finish, and a Stop while it waits sends nothing", async () => {
    const broker = holding();
    const { peek, record, handle, bodies } = await opened("4.4.1", {}, { [takeOf("orders")]: broker.take });
    const first = peek("orders", undefined, "q-1");
    await broker.sent;
    await record.console.cancel?.(handle, { runId: "q-1" }, callContext());
    await rejection(first);
    const second = peek("empty", undefined, "q-2");
    await Bun.sleep(0);
    await record.console.cancel?.(handle, { runId: "q-2" }, callContext());
    expect(refusalOf(await rejection(second))).toEqual({ kind: "cancelled", message: PEEK_CANCELLED_BEFORE_SENT });
    expect(bodies()).toHaveLength(1);
    broker.answer();
    await Bun.sleep(0);
    await peek("empty");
    expect(bodies()).toHaveLength(2);
  });

  test("a Stop during the check says no message was asked for", async () => {
    let started: () => void = () => {};
    const checking = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { peek, record, handle, bodies } = await opened(
      "4.4.1",
      {},
      { [checkOf("orders")]: hangUntilAbort(() => started()) },
    );
    const pending = peek("orders", undefined, "q-check");
    await checking;
    await record.console.cancel?.(handle, { runId: "q-check" }, callContext());
    expect(refusalOf(await rejection(pending))).toEqual({ kind: "cancelled", message: PEEK_CANCELLED_BEFORE_SENT });
    expect(PEEK_CANCELLED_BEFORE_SENT).not.toBe(READ_CANCELLED_BEFORE_START);
    expect(bodies()).toEqual([]);
  });
});

test("the sentence of each status of a peek", () => {
  const context = {
    endpoint: "mq:15672",
    route: "the peek",
    scope: "peek",
    site: "read",
    vhost: "shop",
    name: "orders",
  } as const;
  expect(managementStatusError(400, '{"reason":"540 basic.get not supported by stream queues"}', context).message).toBe(
    "Studio could not read the broker's answer for the peek.",
  );
  expect(managementStatusError(401, '{"reason":"Not_Authorized"}', context).message).toContain(
    'no permissions on virtual host "shop"',
  );
});
