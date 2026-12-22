/**
 * The console's reads of the broker itself, the requests with `read`, through the served record as Studio's host calls
 * it: what each answers from a real broker's listing (tests/fixtures/queue-listing.json), what it says of figures the
 * broker did not publish and of rows it left out, and how a Stop and the call's deadline end it.
 */
import { describe, expect, test } from "bun:test";
import type { ProviderImpl } from "@libredb/provider-sdk/calls";
import {
  BROKER_READ_CANCELLED,
  brokerFiguresNotPublished,
  managementStatusError,
  managementTimeout,
  queuesNotShown,
  sortedAsZero,
  unknownRequestKey,
} from "../../src/errors";
import { MANAGEMENT_ROUTES } from "../../src/management/routes";
import { rabbitmqProviderImpl } from "../../src/provider";
import listing from "../fixtures/queue-listing.json" with { type: "json" };
import { createManagementStub, hangUntilAbort, jsonOk, type ManagementStub } from "../helpers/management-stub";
import {
  AGENT_STATEMENTS,
  answered,
  callContext,
  type Opening,
  openContext,
  readOnly,
  refusalOf,
  rejection,
  served,
} from "../helpers/served";

const COLUMNS =
  "columns=vhost,name,type,state,messages,messages_ready,messages_unacknowledged,consumers,consumer_capacity,message_bytes,message_stats.publish_details.rate,message_stats.deliver_get_details.rate,message_stats.ack_details.rate";
const FIELDS = [
  "vhost",
  "name",
  "type",
  "state",
  "messages",
  "messages_ready",
  "messages_unacknowledged",
  "consumers",
  "consumer_capacity",
  "message_bytes",
  "publish_per_second",
  "deliver_per_second",
  "acknowledge_per_second",
];
const BY_READY = `GET /api/queues?${COLUMNS}&page=1&page_size=100&sort=messages_ready&sort_reverse=true`;
const BY_NAME = `GET /api/queues?${COLUMNS}&page=1&page_size=100&sort=name`;

/** A session on a stubbed broker, with no AMQP port: a read of the broker needs none. */
async function opened(answers: Parameters<typeof createManagementStub>[0] = {}, opening: Opening = {}) {
  const stub: ManagementStub = createManagementStub({
    "GET /api/whoami": jsonOk({ name: "studio-reader", tags: ["management"] }),
    "GET /api/overview?columns=rabbitmq_version,product_name": jsonOk({
      rabbitmq_version: "4.3.6",
      product_name: "RabbitMQ",
    }),
    ...answers,
  });
  const record = served(rabbitmqProviderImpl({ managementTransport: stub.factory }) as ProviderImpl<unknown>);
  const { handle } = await record.open(openContext({ connection: { amqpPort: "" }, ...opening }));
  const sent = stub.requests.length;
  const execute = (request: Record<string, unknown>, ctx = callContext(), runId?: string) =>
    record.console.execute(
      handle,
      {
        statement: JSON.stringify(request),
        page: { unlimited: true },
        ...(runId === undefined ? {} : { runId }),
      },
      ctx,
    );
  return { stub, record, handle, execute, keys: () => stub.keys().slice(sent) };
}

/** A listing of `count` made-up classic queues out of `matched`, with every figure published. */
function page(count: number, matched = count) {
  const items = Array.from({ length: count }, (_, index) => ({
    vhost: "/",
    name: `svc-${index}`,
    type: "classic",
    state: "running",
    messages: 0,
    messages_ready: 0,
    messages_unacknowledged: 0,
    consumers: 0,
    consumer_capacity: 0,
    message_bytes: 0,
    message_stats: { publish_details: { rate: 0 }, deliver_get_details: { rate: 0 }, ack_details: { rate: 0 } },
  }));
  return { filtered_count: matched, items };
}

describe('a "queues" read', () => {
  test.each(["4.2.9", "4.3.6"] as const)(
    "%s: every virtual host's queues, fullest first, as one table in one GET and with no AMQP port",
    async (version) => {
      const { execute, keys } = await opened({ [BY_READY]: jsonOk(listing[version]) });
      const answer = await answered(await execute({ read: "queues", sort: "messages_ready" }));
      expect(keys()).toEqual([BY_READY]);
      expect(answer.fields).toEqual(FIELDS);
      expect(answer.rows.map((row) => `${row.vhost} ${row.name} ${row.type} ${row.messages_ready}`)).toEqual([
        `staging held classic ${version === "4.3.6" ? 96 : 98}`,
        "/ events stream 9",
        "staging ledger quorum 7",
        "staging my-orders classic 5",
        "/ Orders classic 3",
        "/ orders.dlq classic 0",
      ]);
      expect(answer.rows[0]).toMatchObject({
        state: "running",
        messages_unacknowledged: 5,
        consumers: 1,
        publish_per_second: 20,
        deliver_per_second: 10,
        acknowledge_per_second: 10,
      });
      // A stream has no consumer capacity and no message bytes, and a queue no rate of what it never did.
      expect(answer.rows[1]).toMatchObject({ consumer_capacity: null, message_bytes: null, deliver_per_second: null });
      expect(answer.rows[5]).toMatchObject({ messages: 0, consumer_capacity: 0, publish_per_second: null });
      expect(answer.warnings).toEqual([
        {
          message: brokerFiguresNotPublished(["publish_per_second", "deliver_per_second", "acknowledge_per_second"]),
        },
      ]);
      expect(answer.boundApplied).toBeUndefined();
    },
  );

  test("with the broker's statistics off every figure is null, never 0, and one warning names them", async () => {
    const { execute } = await opened({ [BY_READY]: jsonOk(listing.statisticsOff) });
    const answer = await answered(await execute({ read: "queues", sort: "messages_ready" }));
    const figures = FIELDS.slice(4);
    expect(answer.rows).toHaveLength(6);
    for (const row of answer.rows) for (const figure of figures) expect(row[figure]).toBeNull();
    expect(answer.warnings).toEqual([
      { message: sortedAsZero("messages_ready") },
      { message: brokerFiguresNotPublished(figures) },
    ]);
    // By name the order holds whatever the figures say.
    const named = await opened({ [BY_NAME]: jsonOk(listing.statisticsOff) });
    expect((await answered(await named.execute({ read: "queues" }))).warnings).toEqual([
      { message: brokerFiguresNotPublished(figures) },
    ]);
  });

  test("each column holds its own figure of the queue", async () => {
    const { execute, stub } = await opened();
    const queue = {
      vhost: "v",
      name: "n",
      type: "quorum",
      state: "minority",
      messages: 11,
      messages_ready: 12,
      messages_unacknowledged: 13,
      consumers: 14,
      consumer_capacity: 0.15,
      message_bytes: 16,
      message_stats: {
        publish_details: { rate: 17.1 },
        deliver_details: { rate: 1 },
        deliver_get_details: { rate: 18.2 },
        ack_details: { rate: 19.3 },
      },
    };
    stub.answer(BY_NAME, jsonOk({ filtered_count: 1, items: [queue] }));
    expect((await answered(await execute({ read: "queues" }))).rows).toEqual([
      {
        vhost: "v",
        name: "n",
        type: "quorum",
        state: "minority",
        messages: 11,
        messages_ready: 12,
        messages_unacknowledged: 13,
        consumers: 14,
        consumer_capacity: 0.15,
        message_bytes: 16,
        publish_per_second: 17.1,
        deliver_per_second: 18.2,
        acknowledge_per_second: 19.3,
      },
    ]);
  });

  test("rows left out are said before figures left out, and a stream with no consumer count is one of these", async () => {
    const { execute, stub } = await opened();
    const [queue] = page(1).items;
    const { consumers: _, consumer_capacity: __, message_bytes: ___, ...stream } = { ...queue, type: "stream" };
    stub.answer(BY_NAME, jsonOk({ filtered_count: 2, items: [stream] }));
    expect((await answered(await execute({ read: "queues" }))).warnings).toEqual([
      { message: queuesNotShown(1, 2) },
      { message: brokerFiguresNotPublished(["consumers"]) },
    ]);
  });

  test("a 401 on the listing of every virtual host is the user's, and names no virtual host", async () => {
    const { execute, stub } = await opened();
    stub.answer(BY_NAME, { status: 401, body: '{"error":"not_authorised","reason":"Login failed"}' });
    expect(refusalOf(await rejection(execute({ read: "queues" })))).toMatchObject({
      kind: "authentication",
      message: "The broker refused this username and password on the management API.",
    });
  });

  test("a queue past the tree's first page is found by a part of its name, in one virtual host", async () => {
    const key = `GET /api/queues/staging?${COLUMNS}&name=svc-09&page=1&page_size=5&sort=name&use_regex=false`;
    const { execute, keys } = await opened({ [key]: jsonOk(page(5, 100)) });
    const answer = await answered(await execute({ read: "queues", vhost: "staging", name: "svc-09", limit: 5 }));
    expect(keys()).toEqual([key]);
    expect(answer.rowCount).toBe(5);
    expect(answer.boundApplied).toBe(true);
    expect(answer.warnings).toEqual([{ message: queuesNotShown(5, 100) }]);
  });

  test("a result that holds every matched queue, with every figure, has no warning, and an empty one is empty", async () => {
    const { execute, stub } = await opened({ [BY_NAME]: jsonOk(page(3)) });
    const all = await answered(await execute({ read: "queues" }));
    expect(all.warnings).toEqual([]);
    expect(all.boundApplied).toBeUndefined();
    stub.answer(BY_NAME, jsonOk(page(0)));
    const none = await answered(await execute({ read: "queues" }));
    expect(none).toMatchObject({ fields: FIELDS, rows: [], rowCount: 0, warnings: [] });
  });

  test("a virtual host the user cannot use is refused as everywhere else", async () => {
    const key = `GET /api/queues/hidden?${COLUMNS}&page=1&page_size=100&sort=name`;
    const body = '{"error":"not_found","reason":"Not Found"}';
    const { execute } = await opened({ [key]: { status: 404, body } });
    const error = await rejection(execute({ read: "queues", vhost: "hidden" }));
    const context = { endpoint: "127.0.0.1:15672", route: "", scope: "vhost", site: "read", vhost: "hidden" } as const;
    expect(refusalOf(error).message).toBe(managementStatusError(404, body, context).message);
    expect(refusalOf(error).message).toContain('"hidden"');
  });

  test("an agent-mode session refuses it on both of its paths, and sends nothing", async () => {
    const { record, handle, execute, keys } = await opened({}, { policy: AGENT_STATEMENTS });
    const plain = refusalOf(await rejection(execute({ read: "queues" })));
    expect(plain.message).toContain("opened under the read-only policy");
    const statement = refusalOf(await rejection(readOnly(record as never, handle as never, '{"read": "queues"}')));
    expect(statement.message).toStartWith(unknownRequestKey("read"));
    expect(statement.message).toEndWith("Nothing was sent.");
    expect(keys()).toEqual([]);
  });

  test("a Stop ends the read by its run id, and says nothing was read", async () => {
    const { execute, record, handle, stub } = await opened();
    let started = () => {};
    const running = new Promise<void>((resolve) => (started = resolve));
    stub.answer(BY_NAME, hangUntilAbort(started));
    const pending = rejection(execute({ read: "queues" }, callContext(), "run-1"));
    await running;
    expect(await record.console.cancel?.(handle, { runId: "run-1" }, callContext())).toEqual({ cancelled: true });
    expect(refusalOf(await pending)).toMatchObject({ kind: "cancelled", message: BROKER_READ_CANCELLED });
  });

  test("the call's deadline ends the read with the listing's own sentence", async () => {
    const { execute, stub } = await opened();
    stub.answer(BY_NAME, hangUntilAbort());
    const error = await rejection(execute({ read: "queues" }, callContext(300)));
    const context = { endpoint: "127.0.0.1:15672", route: MANAGEMENT_ROUTES["queues-read-all"].label } as const;
    expect(refusalOf(error)).toMatchObject({
      kind: "timeout",
      message: managementTimeout({ ...context, scope: "server", site: "read" }, 1).message,
    });
  });
});
