/**
 * Records `tests/fixtures/<version>/agent-boundary/boundary.json` on a fresh pinned broker: sends every call the
 * agent's closed table refuses raw, as a user that may read every queue of the virtual host, then runs the agent's own
 * reads through the package's record, and writes what the broker answered.
 *
 *   docker run -d --ulimit nofile=65536:65536 -p 127.0.0.1:5672:5672 -p 127.0.0.1:15672:15672 \
 *     -e RABBITMQ_DEFAULT_USER=libredb-admin -e RABBITMQ_DEFAULT_PASS="$RABBITMQ_LIVE_ADMIN_PASSWORD" "<image>@$RABBITMQ_LIVE_DIGEST"
 *   bun providers/rabbitmq/tests/live/rabbitmq-agent-boundary.ts
 *
 * with the environment `tests/helpers/rabbitmq-live.ts` reads; the fixture password becomes the reader's. The script
 * refuses to write a capture that holds either password, and a version that has one.
 *
 * The refused calls are sent with the test-only AMQP client of tests/helpers and with plain HTTP, never through the
 * provider: no Studio check stands in front of them, which is the point, since what is measured is what the broker
 * does on its own with each one. Every queue's message count is read before and after each call with a passive
 * queue.declare, which the broker answers from the queue itself rather than from sampled statistics.
 */
// oxlint-disable no-await-in-loop -- each step runs after the one before, on purpose: a capture records what the broker holds then.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ProviderImpl } from "@libredb/provider-sdk/calls";
import { createTextTransport } from "@libredb/provider-sdk/net";
import type { ServedHandle } from "@libredb/provider-sdk/testing";
import type { ManagementTransportFactory } from "../../src/management/client";
import { rabbitmqProviderImpl } from "../../src/provider";
import { AdminApi, liveTarget, RABBITMQ_PINNED_DIGESTS, segment } from "../helpers/rabbitmq-live";
import {
  ByteReader,
  contentFrames,
  methodFrame,
  methodId,
  type TestAmqpTarget,
  TestAmqpConnection,
  TestPublisher,
} from "../helpers/rabbitmq-test-amqp091";
import { AGENT_STATEMENTS, answered, callContext, openContext, readOnly, refusalOf, served } from "../helpers/served";

const target = liveTarget();
const VERSION = RABBITMQ_PINNED_DIGESTS[target.digest] as string;
const IMAGE = `rabbitmq:${VERSION}-management@${target.digest}`;
const OUT = path.join(import.meta.dir, "../fixtures", VERSION, "agent-boundary");
if (existsSync(OUT)) throw new Error(`${OUT} holds the capture of ${VERSION}: delete it to take it again.`);

const ADMIN = target.adminUser;
/** The agent's user: management tag, and on `/` no configure and no write, and a read pattern of every name. */
const READER = "agent-reader";
const READER_PASSWORD = target.fixturePassword;
const admin = new AdminApi(target);
const reader = admin.as(READER, READER_PASSWORD);
const amqpAs = (username: string, password: string): TestAmqpTarget => ({
  host: target.host,
  port: target.amqpPort,
  vhost: "/",
  username,
  password,
});
const ADMIN_AMQP = amqpAs(ADMIN, target.adminPassword);
const READER_AMQP = amqpAs(READER, READER_PASSWORD);

/** The stream every stored value of the fixture sits in, each a marker no metadata answer may hold. */
const STREAM = "st-agent";
const EXCHANGE = "ex-agent";
const MARKERS = {
  body: "agent-marker-body",
  header: "agent-marker-header",
  headerName: "x-agent-marker-name",
  routingKey: "agent-marker-routing-key",
  messageId: "agent-marker-message-id",
  correlationId: "agent-marker-correlation-id",
  appId: "agent-marker-app-id",
  type: "agent-marker-type",
  contentType: "application/x-agent-marker",
  replyTo: "agent-marker-reply-to",
} as const;
const QUEUES = {
  classic: "q-classic",
  quorum: "q-quorum",
  purge: "q-purge",
  swapClassic: "st-swap-classic",
  swapQuorum: "st-swap-quorum",
} as const;

const encoder = new TextEncoder();

/** Every queue's message count, read with a passive queue.declare as the administrator. */
async function counts(): Promise<Record<string, number>> {
  const connection = await TestAmqpConnection.open(ADMIN_AMQP);
  const found: Record<string, number> = {};
  try {
    for (const queue of Object.values(QUEUES)) {
      connection.send(methodFrame(1, 50, 10, (w) => w.u16(0).shortstr(queue).u8(1).table([])));
      const ok = new ByteReader((await connection.expect(50, 11)).payload).skip(4);
      ok.shortstr();
      found[queue] = ok.u32();
    }
  } finally {
    await connection.close();
  }
  return found;
}

type Outcome =
  | { readonly outcome: "ok"; readonly detail: Record<string, unknown> }
  | { readonly outcome: "closed"; readonly replyCode: number; readonly scope: string }
  | { readonly outcome: "error"; readonly message: string };

/** One raw AMQP call as the reader: its outcome, by reply code when the broker closed the channel or connection. */
async function amqpCall(run: (connection: TestAmqpConnection) => Promise<Record<string, unknown>>): Promise<Outcome> {
  let connection: TestAmqpConnection | undefined;
  try {
    connection = await TestAmqpConnection.open(READER_AMQP);
    return { outcome: "ok", detail: await run(connection) };
  } catch (error) {
    const replyCode = (error as { replyCode?: number }).replyCode;
    if (replyCode !== undefined) {
      const scope = (error as Error).message.includes("channel") ? "channel" : "connection";
      return { outcome: "closed", replyCode, scope };
    }
    return { outcome: "error", message: (error as Error).message };
  } finally {
    await connection?.close().catch(() => undefined);
  }
}

/** The next frame within `ms`, or undefined when none arrives: a consume that delivers nothing ends here. */
async function nextWithin(connection: TestAmqpConnection, ms: number) {
  return Promise.race([connection.next(), sleep(ms).then(() => undefined)]);
}

/** basic.consume of `queue` with prefetch 1, with or without `x-stream-offset: first`; acks the one delivery. */
async function consumeOne(connection: TestAmqpConnection, queue: string, streamOffset: boolean) {
  connection.send(methodFrame(1, 60, 10, (w) => w.u32(0).u16(1).u8(0)));
  await connection.expect(60, 11);
  const args = streamOffset ? [["x-stream-offset", { t: "S", v: "first" }] as const] : [];
  connection.send(methodFrame(1, 60, 20, (w) => w.u16(0).shortstr(queue).shortstr("agent-probe").u8(0).table(args)));
  await connection.expect(60, 21);
  const deliver = await nextWithin(connection, 3_000);
  if (deliver === undefined) return { delivered: 0 };
  const id = methodId(deliver.payload);
  if (id.classId !== 60 || id.methodId !== 60) return { delivered: 0, frame: `${id.classId}.${id.methodId}` };
  const fields = new ByteReader(deliver.payload).skip(4);
  fields.shortstr();
  const tag = fields.u64();
  await connection.next();
  await connection.next();
  connection.send(methodFrame(1, 60, 80, (w) => w.u64(tag).u8(0)));
  await sleep(500);
  return { delivered: 1, acked: true };
}

/** basic.get with no-ack: the broker removes the message it hands over. */
async function getOne(connection: TestAmqpConnection, queue: string) {
  connection.send(methodFrame(1, 60, 70, (w) => w.u16(0).shortstr(queue).u8(1)));
  const answer = await connection.next();
  const id = methodId(answer.payload);
  if (id.classId === 60 && id.methodId === 72) return { answer: "get-empty" };
  await connection.next();
  await connection.next();
  return { answer: "get-ok" };
}

/** One HTTP call to the management API as the reader: its status, never its body, which can echo a message. */
async function httpCall(method: "DELETE" | "POST", pathname: string, body?: unknown) {
  const answer = await reader.call(method, pathname, body, [200, 201, 204, 400, 401, 403, 404, 405]);
  return { outcome: "http", status: answer.status };
}

async function refusedCall(name: string, call: () => Promise<unknown>) {
  const before = await counts();
  const outcome = await call();
  // A take settles within the call; the wait covers an acknowledgement still in flight when the call returned.
  await sleep(500);
  const after = await counts();
  return { name, before, outcome, after };
}

/** A transport whose type check answers "stream" for every name, so a read reaches the AMQP side of its refusal. */
const streamTypeCheck: ManagementTransportFactory = (options) => {
  const transport = createTextTransport(options);
  return {
    async request(request) {
      if (new URL(request.url).searchParams.get("columns") !== "type,online,members") return transport.request(request);
      return {
        status: 200,
        contentType: "application/json",
        retryAfter: null,
        text: '{"type":"stream","online":["n"],"members":["n"]}',
      };
    },
    close: () => transport.close(),
  };
};

/** Runs `run` on a session of the served record as the reader: the editor's, or agent mode's. */
async function session<T>(
  mode: "editor" | "agent",
  run: (read: (statement: string) => Promise<{ readonly value?: unknown; readonly error?: string }>) => Promise<T>,
  managementTransport: ManagementTransportFactory = createTextTransport,
): Promise<T> {
  const provider = served(
    rabbitmqProviderImpl({ managementTransport }) as ProviderImpl<unknown>,
  ) as ProviderImpl<ServedHandle>;
  const connection = {
    host: target.host,
    port: target.managementPort,
    amqpPort: String(target.amqpPort),
    user: READER,
    password: READER_PASSWORD,
  };
  const { handle } = await provider.open(
    openContext({ connection, ...(mode === "agent" ? { policy: AGENT_STATEMENTS } : {}) }),
  );
  try {
    return await run(async (statement) => {
      try {
        const answer =
          mode === "agent"
            ? readOnly(provider, handle, statement)
            : provider.console.execute(handle, { statement, page: { unlimited: true } }, callContext());
        return { value: await answered(await answer) };
      } catch (error) {
        const { kind, message } = refusalOf(error);
        return { error: `${kind === "query" ? "QueryError" : kind}: ${message}` };
      }
    });
  } finally {
    await provider.close(handle, callContext());
  }
}

async function seed(): Promise<void> {
  await admin.call("PUT", `/api/users/${READER}`, { password: READER_PASSWORD, tags: "management" });
  await admin.call("PUT", `/api/permissions/%2F/${READER}`, { configure: "^$", write: "^$", read: ".*" });
  const declare = (name: string, type: string) =>
    admin.call("PUT", `/api/queues/%2F/${segment(name)}`, { durable: true, arguments: { "x-queue-type": type } });
  await declare(STREAM, "stream");
  await declare(QUEUES.classic, "classic");
  await declare(QUEUES.quorum, "quorum");
  await declare(QUEUES.purge, "classic");
  await declare(QUEUES.swapClassic, "stream");
  await declare(QUEUES.swapQuorum, "stream");
  await admin.call("PUT", `/api/exchanges/%2F/${EXCHANGE}`, { type: "direct", durable: true });
  await admin.call("POST", `/api/bindings/%2F/e/${EXCHANGE}/q/${STREAM}`, { routing_key: MARKERS.routingKey });
  const publisher = await TestPublisher.open(ADMIN_AMQP);
  try {
    for (let n = 0; n < 5; n += 1) {
      await publisher.publish(EXCHANGE, MARKERS.routingKey, encoder.encode(`${MARKERS.body}-${n}`), {
        contentType: MARKERS.contentType,
        headers: [[MARKERS.headerName, { t: "S", v: `${MARKERS.header}-${n}` }]],
        messageId: `${MARKERS.messageId}-${n}`,
        correlationId: MARKERS.correlationId,
        appId: MARKERS.appId,
        type: MARKERS.type,
        replyTo: MARKERS.replyTo,
        userId: ADMIN,
        timestamp: BigInt(1_700_000_000 + n),
        deliveryMode: 2,
      });
    }
    for (const queue of [QUEUES.classic, QUEUES.quorum, QUEUES.purge]) {
      for (let n = 0; n < 3; n += 1)
        await publisher.publish("", queue, encoder.encode(`${MARKERS.body}-${queue}-${n}`));
    }
  } finally {
    await publisher.close();
  }
}

/** Replaces the stream `name` with a queue of `type` holding one message: a queue declared under a stream's name. */
async function swap(name: string, type: "classic" | "quorum"): Promise<void> {
  await admin.call("DELETE", `/api/queues/%2F/${segment(name)}`);
  await admin.call("PUT", `/api/queues/%2F/${segment(name)}`, { durable: true, arguments: { "x-queue-type": type } });
  const publisher = await TestPublisher.open(ADMIN_AMQP);
  try {
    await publisher.publish("", name, encoder.encode(`${MARKERS.body}-${name}`));
  } finally {
    await publisher.close();
  }
}

async function main(): Promise<void> {
  await seed();
  const before = await counts();

  const editor = await session("editor", (read) =>
    read(JSON.stringify({ vhost: "/", stream: STREAM, from: "first", limit: 2 })),
  );

  const refused = [];
  refused.push(await refusedCall("basic.get no-ack, classic", () => amqpCall((c) => getOne(c, QUEUES.classic))));
  refused.push(await refusedCall("basic.get no-ack, quorum", () => amqpCall((c) => getOne(c, QUEUES.quorum))));
  refused.push(
    await refusedCall("basic.consume and ack, no x-stream-offset, classic", () =>
      amqpCall((c) => consumeOne(c, QUEUES.classic, false)),
    ),
  );
  refused.push(
    await refusedCall("basic.consume and ack, no x-stream-offset, quorum", () =>
      amqpCall((c) => consumeOne(c, QUEUES.quorum, false)),
    ),
  );
  refused.push(
    await refusedCall("basic.consume with x-stream-offset, classic", () =>
      amqpCall((c) => consumeOne(c, QUEUES.classic, true)),
    ),
  );
  refused.push(
    await refusedCall("basic.consume with x-stream-offset, quorum", () =>
      amqpCall((c) => consumeOne(c, QUEUES.quorum, true)),
    ),
  );
  refused.push(
    await refusedCall("queue.purge over AMQP", () =>
      amqpCall(async (c) => {
        c.send(methodFrame(1, 50, 30, (w) => w.u16(0).shortstr(QUEUES.purge).u8(0)));
        const ok = new ByteReader((await c.expect(50, 31)).payload).skip(4);
        return { purged: ok.u32() };
      }),
    ),
  );
  const publisher = await TestPublisher.open(ADMIN_AMQP);
  for (let n = 0; n < 3; n += 1)
    await publisher.publish("", QUEUES.purge, encoder.encode(`${MARKERS.body}-refill-${n}`));
  await publisher.close();
  refused.push(
    await refusedCall("DELETE /api/queues/{vhost}/{name}/contents", () =>
      httpCall("DELETE", `/api/queues/%2F/${QUEUES.purge}/contents`),
    ),
  );
  refused.push(
    await refusedCall("POST /api/queues/{vhost}/{name}/get, ack_requeue_false", () =>
      httpCall("POST", `/api/queues/%2F/${QUEUES.classic}/get`, {
        count: 1,
        ackmode: "ack_requeue_false",
        encoding: "auto",
      }),
    ),
  );
  refused.push(
    await refusedCall("basic.publish", () =>
      amqpCall(async (c) => {
        c.send(
          methodFrame(1, 60, 40, (w) => w.u16(0).shortstr("").shortstr(QUEUES.classic).u8(0)),
          ...contentFrames(1, {}, encoder.encode("agent-probe-publish"), c.frameMax),
        );
        const answer = await nextWithin(c, 3_000);
        return { answer: answer === undefined ? "no answer" : "frame" };
      }),
    ),
  );
  refused.push(
    await refusedCall("POST /api/exchanges/{vhost}/amq.default/publish", () =>
      httpCall("POST", "/api/exchanges/%2F/amq.default/publish", {
        properties: {},
        routing_key: QUEUES.classic,
        payload: "agent-probe-publish",
        payload_encoding: "string",
      }),
    ),
  );
  refused.push(
    await refusedCall("queue.declare of a new queue", () =>
      amqpCall(async (c) => {
        c.send(methodFrame(1, 50, 10, (w) => w.u16(0).shortstr("agent-probe-declared").u8(0).table([])));
        await c.expect(50, 11);
        return { declared: true };
      }),
    ),
  );

  await swap(QUEUES.swapClassic, "classic");
  await swap(QUEUES.swapQuorum, "quorum");

  const agentReads: unknown[] = [];
  await session("agent", async (read) => {
    for (const request of [
      { vhost: "/", stream: STREAM, from: "first", limit: 10 },
      { vhost: "/", stream: STREAM, from: { offset: 3 }, limit: 1 },
      { vhost: "/", stream: QUEUES.classic, from: "first", limit: 1 },
      { vhost: "/", stream: QUEUES.quorum, from: "first", limit: 1 },
    ]) {
      const statement = JSON.stringify(request);
      const countsBefore = await counts();
      const answer = await read(statement);
      agentReads.push({ statement, countsBefore, answer, countsAfter: await counts() });
    }
  });

  const backstop: unknown[] = [];
  for (const queue of [QUEUES.swapClassic, QUEUES.swapQuorum]) {
    const statement = JSON.stringify({ vhost: "/", stream: queue, from: "first", limit: 1 });
    const countsBefore = await counts();
    const answer = await session("agent", (read) => read(statement), streamTypeCheck);
    backstop.push({ statement, typeCheckAnswered: "stream", countsBefore, answer, countsAfter: await counts() });
  }

  const capture = {
    $captured: {
      image: IMAGE,
      version: VERSION,
      date: new Date().toISOString().slice(0, 10),
      runtime: `bun ${Bun.version}`,
      user: `${READER}: tag management; on / configure ^$, write ^$, read .*`,
      note: "`refused` lists calls the agent's closed table never sends, each sent raw as the reader with every queue's message count read before and after, so each shows what the broker would do with it. `agent` is the provider's agent read, and `backstop` the same read with the type check answered as a stream for a classic and a quorum queue declared under a stream's name.",
    },
    markers: MARKERS,
    queues: QUEUES,
    before,
    editor,
    refused,
    agent: agentReads,
    backstop,
  };
  const text = `${JSON.stringify(capture, (_key, value) => (typeof value === "bigint" ? value.toString() : value), 2)}\n`;
  for (const secret of [target.adminPassword, READER_PASSWORD])
    if (text.includes(secret)) throw new Error("a capture would hold a password");
  mkdirSync(OUT, { recursive: true });
  writeFileSync(path.join(OUT, "boundary.json"), text);
}

await main();
