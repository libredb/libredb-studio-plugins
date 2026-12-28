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
  emptyWithoutStatistics,
  figuresWithoutStatistics,
  managementTimeout,
  ownRowsOnly,
  rowsNotShown,
  sortedAsZero,
  unknownRequestKey,
} from "../../src/errors";
import { MANAGEMENT_ROUTES } from "../../src/management/routes";
import { rabbitmqProviderImpl } from "../../src/provider";
import listings from "../fixtures/broker-listings.json" with { type: "json" };
import listing from "../fixtures/queue-listing.json" with { type: "json" };
import {
  createManagementStub,
  hangUntilAbort,
  jsonOk,
  type ManagementStub,
  requestKey,
  type StubAnswer,
} from "../helpers/management-stub";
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
          message: brokerFiguresNotPublished("queues", [
            "publish_per_second",
            "deliver_per_second",
            "acknowledge_per_second",
          ]),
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
      { message: brokerFiguresNotPublished("queues", figures) },
    ]);
    // By name the order holds whatever the figures say.
    const named = await opened({ [BY_NAME]: jsonOk(listing.statisticsOff) });
    expect((await answered(await named.execute({ read: "queues" }))).warnings).toEqual([
      { message: brokerFiguresNotPublished("queues", figures) },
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
      { message: rowsNotShown("queues and streams", 1, 2, 100) },
      { message: brokerFiguresNotPublished("queues", ["consumers"]) },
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
    expect(answer.warnings).toEqual([{ message: rowsNotShown("queues and streams", 5, 100, 5) }]);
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

  test("a typed virtual host that is missing or that the user cannot use is refused by a sentence that names both", async () => {
    // 4.2.9 and 4.3.6 answer a missing one with the first body, and 4.4.1 answers both cases with the second.
    for (const body of [
      '{"error":"Object Not Found","reason":"Not Found"}',
      '{"error":"not_found","reason":"Not Found"}',
    ]) {
      const key = `GET /api/queues/nope?${COLUMNS}&page=1&page_size=100&sort=name`;
      // oxlint-disable-next-line no-await-in-loop -- one broker's answer at a time.
      const { execute } = await opened({ [key]: { status: 404, body } });
      // oxlint-disable-next-line no-await-in-loop -- one broker's answer at a time.
      const error = await rejection(execute({ read: "queues", vhost: "nope" }));
      expect(refusalOf(error)).toMatchObject({
        kind: "query",
        message:
          'Virtual host "nope" does not exist, or this user has no permissions on it: check the name, or grant this user permissions on the virtual host.',
      });
    }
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

/** A captured broker as `user` meets it: every answer it gave that user, by the request that asked for it. */
function broker(
  version: "4.2.9" | "4.3.6" | "statisticsOff" | "statisticsDisabled",
  user: "reader" | "watcher",
): Record<string, StubAnswer> {
  return Object.fromEntries(
    listings[version][user].map(({ path, status, body }) => [
      requestKey({ method: "GET", url: `http://broker${path}` }),
      { status, body: typeof body === "string" ? body : JSON.stringify(body) },
    ]),
  );
}

/** The one answer `broker` gave `user` whose path starts with `path`. */
function captured<T>(
  version: "4.2.9" | "4.3.6" | "statisticsOff" | "statisticsDisabled",
  user: "reader" | "watcher",
  path: string,
): T {
  const found = listings[version][user].filter((each) => each.path.startsWith(path));
  if (found[0] === undefined) throw new Error(`no answer of ${path}`);
  return found[0].body as T;
}

const keyOf = (path: string): string => requestKey({ method: "GET", url: `http://broker${path}` });
const pathsOf = (keys: readonly string[]): string[] => keys.map((key) => key.slice(4).split("?")[0] ?? "");

describe.each(["4.2.9", "4.3.6"] as const)("%s: the other reads, to a user with the monitoring tag", (version) => {
  test("exchanges: the default one by its label, an internal one, and the policy each has", async () => {
    const { execute, keys } = await opened(broker(version, "watcher"));
    const answer = await answered(await execute({ read: "exchanges", vhost: "staging" }));
    expect(keys()).toHaveLength(1);
    expect(answer.fields).toEqual(["vhost", "name", "type", "durable", "internal", "policy"]);
    expect(answer.rows).toHaveLength(10);
    const plain = { vhost: "staging", durable: true, internal: false, policy: null };
    expect(answer.rows[0]).toEqual({ ...plain, name: "(AMQP default)", type: "direct" });
    expect(answer.rows).toContainEqual({ ...plain, name: "billing", type: "direct", internal: true, policy: "ex" });
    expect(answer.warnings).toEqual([]);
    const named = await answered(await execute({ read: "exchanges", name: "bill" }));
    expect(named.rows.map((row) => row.name)).toEqual(["billing"]);
  });

  test("bindings: by source, then destination, and a name is a part of either", async () => {
    const { execute, keys } = await opened(broker(version, "watcher"));
    const answer = await answered(await execute({ read: "bindings", vhost: "staging" }));
    expect(keys()).toHaveLength(1);
    expect(answer.fields).toEqual(["vhost", "source", "destination", "destination_type", "routing_key", "arguments"]);
    expect(answer.rows.map((row) => `${row.source} -> ${row.destination}`)).toEqual([
      "(AMQP default) -> held",
      "(AMQP default) -> ledger",
      "(AMQP default) -> moved",
      "(AMQP default) -> moved.to",
      "(AMQP default) -> my-orders",
      "direct -> held",
      "orders.topic -> ledger",
    ]);
    expect(answer.rows[6]).toEqual({
      vhost: "staging",
      source: "orders.topic",
      destination: "ledger",
      destination_type: "queue",
      routing_key: "order.*",
      arguments: { team: "billing" },
    });
    expect(answer.warnings).toEqual([]);
    const by = async (name: string) => {
      const { rows, warnings } = await answered(await execute({ read: "bindings", vhost: "staging", name }));
      // Every match is shown, so nothing says that rows were left out.
      expect(warnings).toEqual([]);
      return rows.map((row) => row.destination);
    };
    expect(await by("LEDG")).toEqual(["ledger", "ledger"]);
    expect(await by("orders.t")).toEqual(["ledger"]);
    expect(await by("order.*")).toEqual([]);
  });

  test("policies: every virtual host's, with the definition whole", async () => {
    const { execute } = await opened(broker(version, "watcher"));
    const answer = await answered(await execute({ read: "policies" }));
    expect(answer.fields).toEqual(["vhost", "name", "pattern", "apply_to", "definition", "priority"]);
    expect(answer.rows.map((row) => `${row.vhost} ${row.name}`)).toEqual([
      "/ dlq",
      "staging ex",
      "staging limit-orders",
    ]);
    expect(answer.rows[2]).toEqual({
      vhost: "staging",
      name: "limit-orders",
      pattern: "^my-",
      apply_to: "queues",
      definition: { "max-length": 1000 },
      priority: 5,
    });
    const one = await answered(await execute({ read: "policies", vhost: "staging", name: "LIMIT" }));
    expect(one.rows.map((row) => row.name)).toEqual(["limit-orders"]);
  });

  test("consumers: who holds a queue, a shovel inside the broker among them", async () => {
    const { execute, keys } = await opened(broker(version, "watcher"));
    const answer = await answered(await execute({ read: "consumers" }));
    expect(pathsOf(keys())).toEqual(["/api/consumers", "/api/whoami"]);
    expect(answer.fields).toEqual([
      "vhost",
      "queue",
      "user",
      "connection",
      "channel",
      "peer_host",
      "peer_port",
      "prefetch_count",
      "ack_required",
      "active",
    ]);
    expect(answer.rows.map((row) => `${row.vhost} ${row.queue} ${row.user}`)).toEqual([
      "/ mqtt-subscription-sensor-1qos1 lab",
      "staging held lab",
      "staging moved none",
    ]);
    expect(answer.rows[1]).toMatchObject({ channel: 2, prefetch_count: 5, ack_required: true, active: true });
    expect(answer.rows[1]?.connection).toBe(
      `${answer.rows[1]?.peer_host}:${answer.rows[1]?.peer_port} -> ${String(answer.rows[1]?.connection).split(" -> ")[1]}`,
    );
    expect(answer.rows[2]).toMatchObject({ peer_host: null, peer_port: null, channel: 1 });
    expect(answer.warnings).toEqual([]);
    const held = await answered(await execute({ read: "consumers", vhost: "staging", name: "hel" }));
    expect(held.rows.map((row) => row.queue)).toEqual(["held"]);
  });

  test("connections: most channels first, of one virtual host or all, and the client's own name for each", async () => {
    const { execute, keys } = await opened(broker(version, "watcher"));
    const all = await answered(await execute({ read: "connections" }));
    expect(pathsOf(keys())).toEqual(["/api/connections", "/api/whoami"]);
    expect(all.fields).toEqual([
      "name",
      "user_provided_name",
      "user",
      "vhost",
      "peer_host",
      "peer_port",
      "state",
      "channels",
    ]);
    expect(all.rows).toHaveLength(6);
    expect(all.rows.slice(0, 2).map((row) => row.channels)).toEqual([1, 1]);
    const staging = await answered(await execute({ read: "connections", vhost: "staging" }));
    expect(pathsOf(keys())[2]).toBe("/api/vhosts/staging/connections");
    expect(staging.rows.map((row) => row.channels)).toEqual([1, 1, 0, null, null]);
    expect(
      staging.rows
        .map((row) => row.user_provided_name)
        .slice(0, 2)
        .sort(),
    ).toEqual(["perf-test-consumer-0", "perf-test-producer-0"]);
    // A shovel's connection has no peer, no state and no channel count, and the MQTT client no channel count.
    expect(staging.rows[4]).toMatchObject({ user: "none", peer_host: null, peer_port: null, state: null });
    expect(all.warnings).toEqual([]);
    expect(staging.warnings).toEqual([]);
    const named = await answered(await execute({ read: "connections", name: "5672" }));
    const namedInOne = await answered(await execute({ read: "connections", vhost: "staging", name: "5672" }));
    expect(named.rows).toHaveLength(3);
    expect(new Set(namedInOne.rows.map((row) => row.name))).toEqual(new Set(named.rows.map((row) => row.name)));
  });

  test("channels: most unacknowledged first, of one virtual host or all", async () => {
    const { execute } = await opened(broker(version, "watcher"));
    const all = await answered(await execute({ read: "channels" }));
    const staging = await answered(await execute({ read: "channels", vhost: "staging" }));
    expect(all.fields).toEqual([
      "connection",
      "channel",
      "vhost",
      "user",
      "messages_unacknowledged",
      "prefetch_count",
      "consumers",
      "state",
    ]);
    for (const answer of [all, staging]) {
      expect(answer.rows).toHaveLength(4);
      expect(answer.rows[0]).toMatchObject({
        channel: 2,
        vhost: "staging",
        user: "lab",
        messages_unacknowledged: 5,
        prefetch_count: 5,
        consumers: 1,
        state: "running",
      });
      expect(answer.warnings).toEqual([]);
    }
    const named = await answered(await execute({ read: "channels", name: "5672" }));
    const namedInOne = await answered(await execute({ read: "channels", vhost: "staging", name: "5672 (2)" }));
    expect(named.rows).toHaveLength(2);
    expect(namedInOne.rows).toEqual([all.rows[0]]);
  });

  test("nodes: memory, disk and file descriptors against their limits", async () => {
    const { execute, keys } = await opened(broker(version, "watcher"));
    const answer = await answered(await execute({ read: "nodes" }));
    expect(pathsOf(keys())).toEqual(["/api/nodes"]);
    const [node] = captured<readonly Record<string, unknown>[]>(version, "watcher", "/api/nodes");
    expect(answer.rows).toEqual([
      {
        name: "rabbit@rabbit-lab",
        running: true,
        memory_used: node?.mem_used,
        memory_limit: node?.mem_limit,
        memory_alarm: false,
        disk_free: node?.disk_free,
        disk_free_limit: 50000000,
        disk_free_alarm: false,
        file_descriptors_used: node?.fd_used,
        file_descriptors_total: 1024,
        partitions: [],
      },
    ]);
    expect(answer.warnings).toEqual([]);
  });

  test("without the tag an empty answer says it is the user's own alone, and the nodes are refused by the tag's name", async () => {
    const { execute } = await opened(broker(version, "reader"));
    for (const read of ["consumers", "connections", "channels"] as const) {
      for (const vhost of [undefined, "staging"]) {
        const answer = await answered(await execute({ read, ...(vhost === undefined ? {} : { vhost }) }));
        expect(answer.rows).toEqual([]);
        expect(answer.warnings).toEqual([{ message: ownRowsOnly(read) }]);
      }
    }
    const refused = refusalOf(await rejection(execute({ read: "nodes" })));
    expect(refused.message).toBe(
      "The broker shows the node listing only to a user with the monitoring or administrator tag, and this user has neither.",
    );
    // What needs no tag has no such warning.
    for (const read of ["exchanges", "bindings", "policies"])
      expect((await answered(await execute({ read, vhost: "staging" }))).warnings).toEqual([]);
  });
});

describe("the other reads", () => {
  const CONNECTIONS = listings["4.3.6"].watcher.find((each) => each.path.startsWith("/api/connections?"))?.path ?? "";

  test.each([
    [["management"], true],
    [["policymaker"], true],
    [[], true],
    [["administrator"], false],
    [["management", "monitoring"], false],
  ])("a user tagged %j is warned of its own rows alone: %p", async (tags, warned) => {
    const { execute, stub } = await opened(broker("4.3.6", "watcher"));
    stub.answer("GET /api/whoami", jsonOk({ name: "someone", tags }));
    const answer = await answered(await execute({ read: "connections" }));
    expect(answer.rows).toHaveLength(6);
    expect(answer.warnings).toEqual(warned ? [{ message: ownRowsOnly("connections") }] : []);
  });

  test("with the broker's statistics off an empty listing is no proof, a refused one says why, and node figures are empty", async () => {
    const { execute, keys } = await opened(broker("statisticsOff", "watcher"));
    const connections = await answered(await execute({ read: "connections" }));
    expect(connections).toMatchObject({ rows: [], warnings: [{ message: emptyWithoutStatistics("connections") }] });
    expect(pathsOf(keys())).toEqual(["/api/connections", "/api/whoami", "/api/overview"]);
    const channels = await answered(await execute({ read: "channels" }));
    expect(channels.warnings).toEqual([{ message: emptyWithoutStatistics("channels") }]);
    for (const [request, label] of [
      [{ read: "consumers" }, "the consumer listing"],
      [{ read: "channels", vhost: "staging" }, "the channel listing"],
    ] as const)
      expect(refusalOf(await rejection(execute(request)))).toMatchObject({
        kind: "query",
        message: `The broker's statistics are off (management_agent.disable_metrics_collector or management.disable_stats), and without them it does not answer ${label}.`,
      });
    const nodes = await answered(await execute({ read: "nodes" }));
    expect(nodes.rows[0]).toMatchObject({
      name: "rabbit@rabbit-lab",
      running: true,
      memory_used: null,
      partitions: null,
    });
    expect(nodes.warnings).toEqual([{ message: brokerFiguresNotPublished("nodes", nodes.fields.slice(2)) }]);
  });

  test("with management.disable_stats alone, rows without figures say so, and a listing that has them says nothing", async () => {
    const { execute, keys } = await opened(broker("statisticsDisabled", "watcher"));
    for (const read of ["connections", "channels"] as const) {
      const answer = await answered(await execute({ read }));
      expect(answer.rows.length).toBeGreaterThan(3);
      expect(answer.warnings).toEqual([{ message: figuresWithoutStatistics(read) }]);
    }
    expect(pathsOf(keys())).toEqual([
      "/api/connections",
      "/api/whoami",
      "/api/overview",
      "/api/channels",
      "/api/whoami",
      "/api/overview",
    ]);
    const staging = await answered(await execute({ read: "connections", vhost: "staging" }));
    expect(staging.rows[0]?.channels).toBe(1);
    expect(staging.warnings).toEqual([]);
    // A shovel's connection has no channel count whatever the setting, so its empty cell says nothing of the statistics.
    const shovels = await answered(await execute({ read: "connections", vhost: "staging", name: "<rabbit@" }));
    expect(shovels.rows.map((row) => row.channels)).toEqual([null, null]);
    expect(shovels.warnings).toEqual([]);
  });

  test("rows are ordered by every key the order names, whatever order the broker sent them in", async () => {
    const read = async (path: string, rows: readonly unknown[], request: Record<string, unknown>, key: string) => {
      const { execute, stub } = await opened(broker("4.3.6", "watcher"));
      const at = listings["4.3.6"].watcher.find((each) => each.path.split("?")[0] === path)?.path ?? path;
      stub.answer(keyOf(at), jsonOk(rows));
      return (await answered(await execute(request))).rows.map((row) => row[key]);
    };
    const binding = (vhost: string, source: string, destination: string, routing_key: string) => ({
      vhost,
      source,
      destination,
      destination_type: "queue",
      routing_key,
      arguments: {},
    });
    const bindings = [
      binding("b", "a", "a", "5"),
      binding("a", "b", "a", "4"),
      binding("a", "a", "b", "3"),
      binding("a", "a", "a", "2"),
      binding("a", "a", "a", "1"),
    ];
    expect(await read("/api/bindings", bindings, { read: "bindings" }, "routing_key")).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
    ]);
    const policy = (vhost: string, name: string, priority: number) => ({
      vhost,
      name,
      pattern: "",
      "apply-to": "all",
      definition: {},
      priority,
    });
    expect(
      await read(
        "/api/policies",
        [policy("b", "a", 3), policy("a", "b", 2), policy("a", "a", 1)],
        { read: "policies" },
        "priority",
      ),
    ).toEqual([1, 2, 3]);
    const consumer = (vhost: string, queue: string, connection: string, number: number, prefetch_count: number) => ({
      queue: { vhost, name: queue },
      channel_details: { connection_name: connection, number, user: "lab" },
      prefetch_count,
      ack_required: true,
      active: true,
    });
    const consumers = [
      consumer("b", "a", "a", 1, 5),
      consumer("a", "b", "a", 1, 4),
      consumer("a", "a", "b", 1, 3),
      consumer("a", "a", "a", 2, 2),
      consumer("a", "a", "a", 1, 1),
    ];
    expect(await read("/api/consumers", consumers, { read: "consumers" }, "prefetch_count")).toEqual([1, 2, 3, 4, 5]);
    const connection = (name: string, channels: number) => ({ name, vhost: "staging", user: "lab", channels });
    expect(
      await read(
        "/api/vhosts/staging/connections",
        [connection("c", 1), connection("b", 1), connection("a", 9)],
        { read: "connections", vhost: "staging" },
        "name",
      ),
    ).toEqual(["a", "b", "c"]);
    const channel = (name: string, number: number, messages_unacknowledged: number, prefetch_count: number) => ({
      connection_details: { name },
      number,
      vhost: "staging",
      user: "lab",
      messages_unacknowledged,
      prefetch_count,
    });
    expect(
      await read(
        "/api/vhosts/staging/channels",
        [channel("b", 1, 0, 4), channel("a", 2, 0, 3), channel("a", 1, 0, 2), channel("z", 1, 7, 1)],
        { read: "channels", vhost: "staging" },
        "prefetch_count",
      ),
    ).toEqual([1, 2, 3, 4]);
    const nodes = [
      { name: "rabbit@b", running: true },
      { name: "rabbit@a", running: true },
    ];
    expect(await read("/api/nodes", nodes, { read: "nodes" }, "name")).toEqual(["rabbit@a", "rabbit@b"]);
  });

  test("each alarm and each flag is the broker's own member of that name", async () => {
    const { execute, stub } = await opened(broker("4.3.6", "watcher"));
    const pathOf = (path: string) =>
      keyOf(listings["4.3.6"].watcher.find((each) => each.path.startsWith(path))?.path ?? "");
    stub.answer(
      pathOf("/api/nodes?"),
      jsonOk([{ name: "rabbit@a", running: true, mem_alarm: true, disk_free_alarm: false }]),
    );
    expect((await answered(await execute({ read: "nodes" }))).rows[0]).toMatchObject({
      memory_alarm: true,
      disk_free_alarm: false,
    });
    // An empty list where the broker has no channel to name.
    const consumer = { queue: { vhost: "/", name: "q" }, channel_details: [], ack_required: false, active: true };
    stub.answer(pathOf("/api/consumers?"), jsonOk([consumer]));
    expect((await answered(await execute({ read: "consumers" }))).rows[0]).toMatchObject({
      user: null,
      ack_required: false,
      active: true,
    });
  });

  test("a routing key past 255 bytes, a fractional priority and a long policy name are shown, as the broker takes them", async () => {
    // An MQTT client's topic becomes its binding's routing key, and the management API bounds neither of the others.
    const long = "t/".repeat(150);
    const { execute, stub } = await opened();
    const binding = { vhost: "/", source: "amq.topic", destination: "q", destination_type: "queue", arguments: {} };
    stub.answer(
      keyOf("/api/bindings?columns=vhost,source,destination,destination_type,routing_key,arguments"),
      jsonOk([{ ...binding, routing_key: long }]),
    );
    expect((await answered(await execute({ read: "bindings" }))).rows[0]?.routing_key).toBe(long);
    const policy = { vhost: "/", name: long, pattern: "", "apply-to": "all", definition: {}, priority: 1.5 };
    stub.answer("GET /api/policies", jsonOk([policy]));
    expect((await answered(await execute({ read: "policies" }))).rows[0]).toMatchObject({ name: long, priority: 1.5 });
    const exchange = { vhost: "/", name: "ex", type: "direct", durable: true, internal: false, policy: long };
    stub.answer(
      keyOf("/api/exchanges?columns=vhost,name,type,durable,internal,policy&page=1&page_size=100&sort=name"),
      jsonOk({ filtered_count: 1, items: [exchange] }),
    );
    expect((await answered(await execute({ read: "exchanges" }))).rows[0]?.policy).toBe(long);
  });

  test("a client's text that nests too deep for the results grid is shown as base64, and one past a cell is cut", async () => {
    // Studio's row detail reads a text that parses as JSON back as JSON, with no bound on its depth.
    const deep = `${"[".repeat(5_000)}${"]".repeat(5_000)}`;
    const shown = `${Buffer.from(deep).toString("base64")} (10000 bytes)`;
    const flat = `${"[".repeat(64)}${"]".repeat(64)}`;
    const { execute, stub } = await opened(broker("4.3.6", "watcher"));
    const binding = { vhost: "/", source: "amq.topic", destination_type: "queue", arguments: { "x-match": deep } };
    stub.answer(
      keyOf("/api/bindings?columns=vhost,source,destination,destination_type,routing_key,arguments"),
      jsonOk([
        { ...binding, destination: "a", routing_key: deep },
        { ...binding, destination: "b", routing_key: flat },
        { ...binding, destination: "c", routing_key: "k".repeat(70_000) },
        { ...binding, destination: "d", routing_key: "" },
      ]),
    );
    const bindings = await answered(await execute({ read: "bindings" }));
    expect(bindings.rows.map((row) => row.routing_key)).toEqual([shown, flat, "k".repeat(65_536), ""]);
    expect(bindings.rows[0]?.arguments).toEqual({ "x-match": deep });
    expect(bindings.warnings).toEqual([
      { message: "1 cell was cut at 65,536 characters." },
      { message: "1 cell nests deeper than 64 levels and is shown as base64." },
    ]);
  });

  test("every text a read takes from the broker follows that rule, whatever its column", async () => {
    const deep = `${"[".repeat(200)}${"]".repeat(200)}`;
    const shown = `${Buffer.from(deep).toString("base64")} (400 bytes)`;
    const { execute, stub } = await opened(broker("4.3.6", "watcher"));
    const at = { vhost: deep, user: deep };
    const items: Record<string, readonly [item: Record<string, unknown>, columns: readonly string[]]> = {
      queues: [{ ...at, name: deep, type: "classic" }, ["vhost", "name"]],
      exchanges: [
        { ...at, name: deep, type: "direct", durable: true, internal: false, policy: deep },
        ["vhost", "name", "policy"],
      ],
      bindings: [
        { ...at, source: deep, destination: deep, destination_type: "queue", routing_key: deep, arguments: {} },
        ["vhost", "source", "destination", "routing_key"],
      ],
      policies: [
        { ...at, name: deep, pattern: deep, "apply-to": "all", definition: {}, priority: 0 },
        ["vhost", "name", "pattern"],
      ],
      consumers: [
        { queue: { vhost: deep, name: deep }, channel_details: { user: deep, connection_name: deep } },
        ["vhost", "queue", "user", "connection"],
      ],
      connections: [{ ...at, name: deep, user_provided_name: deep }, ["name", "user_provided_name", "user", "vhost"]],
      channels: [{ ...at, number: 1, connection_details: { name: deep } }, ["connection", "vhost", "user"]],
    };
    const asked: Record<string, string> = {
      queues: BY_NAME,
      exchanges: keyOf("/api/exchanges?columns=vhost,name,type,durable,internal,policy&page=1&page_size=100&sort=name"),
    };
    for (const [read, [item, columns]] of Object.entries(items)) {
      const key =
        asked[read] ??
        keyOf(listings["4.3.6"].watcher.find((each) => new RegExp(`^/api/${read}([?]|$)`).test(each.path))?.path ?? "");
      stub.answer(key, jsonOk(key.includes("&page=1") ? { filtered_count: 1, items: [item] } : [item]));
      // oxlint-disable-next-line no-await-in-loop -- one read after another
      const { rows, warnings } = await answered(await execute({ read }));
      const based = Object.entries(rows[0] ?? {}).filter(([, cell]) => cell === shown);
      expect([read, based.map(([column]) => column)]).toEqual([read, [...columns]]);
      expect(JSON.stringify(rows)).not.toContain(deep);
      expect(warnings?.at(-1)?.message).toBe(
        `${columns.length} cells nest deeper than 64 levels and are shown as base64.`,
      );
    }
  });

  test("what the broker left out is said before what a cell could not show", async () => {
    const deep = `${"[".repeat(65)}${"]".repeat(65)}`;
    const { execute, stub } = await opened();
    stub.answer(BY_NAME, jsonOk({ filtered_count: 2, items: [{ vhost: "/", name: deep, type: "classic" }] }));
    const { warnings } = await answered(await execute({ read: "queues" }));
    expect(warnings).toHaveLength(3);
    expect(warnings?.at(-1)?.message).toBe("1 cell nests deeper than 64 levels and is shown as base64.");
  });

  test("a virtual host, queue or exchange of a name past 255 bytes is a row, beside the others", async () => {
    // The broker names an MQTT client's queue after its client id, and the management API bounds a queue's name alone.
    const long = "n".repeat(300);
    const { execute, stub } = await opened(broker("4.3.6", "watcher"));
    const captureOf = (kind: string) =>
      keyOf(listings["4.3.6"].watcher.find((each) => each.path.startsWith(`/api/${kind}?`))?.path ?? "");
    const asked: Record<string, string> = {
      queues: BY_NAME,
      exchanges: keyOf("/api/exchanges?columns=vhost,name,type,durable,internal,policy&page=1&page_size=100&sort=name"),
    };
    const rows = async (kind: string, item: Record<string, unknown>) => {
      const key = asked[kind] ?? captureOf(kind);
      stub.answer(key, jsonOk(key.includes("&page=1") ? { filtered_count: 1, items: [item] } : [item]));
      return (await answered(await execute({ read: kind }))).rows[0];
    };
    expect(await rows("queues", { vhost: long, name: long, type: "classic" })).toMatchObject({
      vhost: long,
      name: long,
    });
    expect(
      await rows("exchanges", { vhost: long, name: long, type: "direct", durable: true, internal: false }),
    ).toMatchObject({ vhost: long, name: long });
    const binding = { source: long, destination: long, destination_type: "queue", routing_key: "", arguments: {} };
    expect(await rows("bindings", { vhost: long, ...binding })).toMatchObject({
      vhost: long,
      source: long,
      destination: long,
    });
    expect(await rows("consumers", { queue: { vhost: long, name: long } })).toMatchObject({ vhost: long, queue: long });
    expect(await rows("connections", { name: long, vhost: long })).toMatchObject({ name: long, vhost: long });
    expect(await rows("channels", { number: 1, vhost: long })).toMatchObject({ vhost: long });
    const policy = { vhost: long, name: "p", pattern: "", "apply-to": "all", definition: {}, priority: 0 };
    stub.answer("GET /api/policies", jsonOk([policy]));
    expect((await answered(await execute({ read: "policies" }))).rows[0]).toMatchObject({ vhost: long });
  });

  test("an empty listing with the statistics on has no warning, and one with rows asks nothing of them", async () => {
    const { execute, keys, stub } = await opened(broker("4.3.6", "watcher"));
    await execute({ read: "connections" });
    expect(pathsOf(keys())).not.toContain("/api/overview");
    stub.answer(keyOf(CONNECTIONS), jsonOk({ filtered_count: 0, items: [] }));
    expect((await answered(await execute({ read: "connections" }))).warnings).toEqual([]);
  });

  test("a consumer the broker names no client of, an AMQP 1.0 one on 4.2.9 and 4.3.6, is a row with empty cells", async () => {
    const { execute, stub } = await opened(broker("4.3.6", "watcher"));
    const everyConsumer = listings["4.3.6"].watcher.find(({ path }) => path.startsWith("/api/consumers?"))?.path ?? "";
    const consumer = {
      channel_details: {},
      ack_required: true,
      active: true,
      prefetch_count: 0,
      queue: { name: "src", vhost: "/" },
    };
    stub.answer(keyOf(everyConsumer), jsonOk([consumer]));
    const answer = await answered(await execute({ read: "consumers" }));
    expect(answer.warnings).toEqual([]);
    expect(answer.rows).toEqual([
      {
        vhost: "/",
        queue: "src",
        user: null,
        connection: null,
        channel: null,
        peer_host: null,
        peer_port: null,
        prefetch_count: 0,
        ack_required: true,
        active: true,
      },
    ]);
  });

  test("a name matches the letters A to Z in either case and any other letter as written, as the broker does", async () => {
    const policy = { vhost: "/", pattern: ".*", "apply-to": "queues", definition: { "max-length": 1 }, priority: 0 };
    const { execute, stub } = await opened();
    stub.answer(
      "GET /api/policies",
      jsonOk([
        { ...policy, name: "É-Cafe" },
        { ...policy, name: "é-cafe" },
      ]),
    );
    const named = async (name: string) =>
      (await answered(await execute({ read: "policies", name }))).rows.map((row) => row.name);
    expect(await named("-CAFE")).toEqual(["É-Cafe", "é-cafe"]);
    expect(await named("é")).toEqual(["é-cafe"]);
  });

  test("a limit cuts a listing the broker sends whole, and says how many matched", async () => {
    const { execute } = await opened(broker("4.3.6", "watcher"));
    const answer = await answered(await execute({ read: "bindings", vhost: "staging", limit: 2 }));
    expect(answer.rows.map((row) => row.destination)).toEqual(["held", "ledger"]);
    expect(answer.boundApplied).toBe(true);
    expect(answer.warnings).toEqual([{ message: rowsNotShown("bindings", 2, 7, 2) }]);
    const paged = await opened({
      [keyOf(CONNECTIONS)]: jsonOk({
        filtered_count: 900,
        items: captured<{ items: unknown[] }>("4.3.6", "watcher", "/api/connections?").items,
      }),
      [keyOf("/api/overview?columns=disable_stats")]: jsonOk({ disable_stats: false }),
      "GET /api/whoami": jsonOk({ name: "watcher", tags: ["monitoring"] }),
    });
    const most = await answered(await paged.execute({ read: "connections" }));
    expect(most.boundApplied).toBe(true);
    expect(most.warnings).toEqual([{ message: rowsNotShown("connections", 6, 900, 100) }]);
  });

  test("rows past the result's byte budget are left out and counted, and raising the limit is not advised", async () => {
    const { execute, stub } = await opened();
    const key = keyOf("/api/bindings/%2F?columns=vhost,source,destination,destination_type,routing_key,arguments");
    const wide = (n: number) => ({
      vhost: "/",
      source: "ex",
      destination: `q${n}`,
      destination_type: "queue",
      routing_key: "",
      arguments: { wide: "x".repeat(3_000_000) },
    });
    stub.answer(key, jsonOk([wide(3), wide(1), wide(2)]));
    const answer = await answered(await execute({ read: "bindings", vhost: "/" }));
    expect(answer.rows.map((row) => row.destination)).toEqual(["q1", "q2"]);
    const [warning] = answer.warnings ?? [];
    expect(warning?.message).toStartWith("3 bindings match and the first 2 are shown");
    expect(warning?.message).not.toContain('"limit"');
  });

  test("the advice to raise the limit is given only where it can be raised", () => {
    expect(rowsNotShown("bindings", 100, 5000, 100)).toBe(
      '5,000 bindings match and the first 100 are shown: name a longer part in "name", or raise "limit", at most 500.',
    );
    expect(rowsNotShown("bindings", 500, 5000, 500)).toBe(
      '5,000 bindings match and the first 500 are shown: name a longer part in "name".',
    );
  });
});
