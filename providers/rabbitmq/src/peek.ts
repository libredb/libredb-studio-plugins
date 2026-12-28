/**
 * A peek: the console's look at the first messages of a classic or quorum queue, the request with `peek`.
 *
 * The gate (`peek-policy.ts`), then one POST whose answer holds the messages: the broker takes them, writes them as
 * JSON and puts them back, marked redelivered. A consumer that takes messages meanwhile gets the ones behind them first.
 * Left alone, a queue keeps their order, but for a quorum one two peeks work on at once (measured on 4.4.1). A row is
 * one message from the head of the queue, its cells read as a stream read's are (`render.ts`), with these differences of
 * the source:
 * - headers come as JSON, which has lost their wire tags: bytes that are not UTF-8 arrive as the broker's own
 *   "Not UTF-8, base64 is: ..." text and an empty value as "undefined". They can nest to any depth, so what is past
 *   the depth a stream read shows is replaced here;
 * - `redelivered` takes the place of a stream's `offset`: a queue gives a message no position of its own;
 * - four columns say why a message was dead-lettered (`death.ts`), where a stream read shows the header alone.
 *
 * The answer says what it leaves out: the messages ready behind the last row, and that a message a consumer holds
 * unacknowledged is none of them.
 */
import { DEATH_FIELDS, deathCells } from "./death";
import { PEEK_EMPTY, peekBehind, peekOfExchange, refusedBeforeSend } from "./errors";
import { RABBITMQ_BODY_PREFIX_BYTES, RABBITMQ_CELL_CHARS, RABBITMQ_HEADER_DEPTH } from "./limits";
import type { BrokerGet } from "./broker-read";
import type { PeekAsk, PeekedMessage } from "./management/client";
import { type PeekPolicy, requirePeekableQueue, requirePeekAllowed, requireQuorumPeek } from "./peek-policy";
import { emptyTally, payloadCell, type RenderTally, timestampText, wordCell } from "./render";
import type { PeekRequest } from "./request";
import { type QueryResult, tallyWarnings } from "./results";

/** What a peek asks the broker, each under the read's own signal; `post` is the one POST. */
export interface PeekCalls {
  readonly get: BrokerGet;
  /** Whether a failure of the queue's check is that of a name only an exchange has. */
  readonly isExchangeName: (error: unknown) => Promise<boolean>;
  readonly post: (ask: PeekAsk) => Promise<readonly PeekedMessage[]>;
}

const FIELDS = [
  "timestamp",
  "exchange",
  "routing_key",
  "redelivered",
  ...DEATH_FIELDS,
  "headers",
  "properties",
  "payload",
  "payload_encoding",
  "payload_bytes",
];

/** The properties of the properties cell, in a stream read's order; `headers` and `timestamp` have columns of their own. */
const PROPERTIES = [
  "content_type",
  "content_encoding",
  "delivery_mode",
  "priority",
  "correlation_id",
  "reply_to",
  "expiration",
  "message_id",
  "type",
  "user_id",
  "app_id",
  "cluster_id",
];

const TOO_DEEP = `[nested deeper than ${RABBITMQ_HEADER_DEPTH} levels]`;

/** `value` with at most `levels` levels of objects and arrays, so this recursion is bounded whatever was sent. */
function shallow(value: unknown, levels: number): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (levels === 0) return TOO_DEEP;
  if (Array.isArray(value)) return value.map((item) => shallow(item, levels - 1));
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, shallow(item, levels - 1)]));
}

/** The headers or properties in their order while the cell stays within its bound; the first one past it ends the cell. */
function tableCell(entries: readonly (readonly [string, unknown])[], tally: RenderTally): Record<string, unknown> {
  const kept: [string, unknown][] = [];
  let length = 1;
  for (const [name, sent] of entries) {
    const value = shallow(sent, RABBITMQ_HEADER_DEPTH - 1);
    // `"name":value` and the comma or the brace after it.
    length += JSON.stringify(name).length + JSON.stringify(value).length + 2;
    if (length > RABBITMQ_CELL_CHARS) {
      tally.cellsCut += 1;
      break;
    }
    kept.push([name, value]);
  }
  return Object.fromEntries(kept);
}

function row(message: PeekedMessage, tally: RenderTally): Record<string, unknown> {
  const { properties } = message;
  const type = typeof properties.type === "string" ? Buffer.from(properties.type) : undefined;
  const { payload, encoding } = payloadCell(
    { body: message.body, bodySize: message.bodySize, properties: type === undefined ? {} : { type } },
    tally,
  );
  return {
    timestamp: message.timestamp === null ? null : timestampText(message.timestamp, tally),
    exchange: wordCell(message.exchange, tally),
    // Published over the management API or MQTT, it can be longer than the 255 bytes AMQP 0-9-1 allows.
    routing_key: wordCell(message.routingKey, tally),
    redelivered: message.redelivered,
    ...deathCells(message.headers, tally),
    headers: tableCell(Object.entries(message.headers), tally),
    // Published over AMQP 1.0, a property can be longer than the 255 bytes AMQP 0-9-1 allows one.
    properties: tableCell(
      PROPERTIES.filter((name) => properties[name] !== undefined).map((name) => [name, properties[name]] as const),
      tally,
    ),
    payload,
    payload_encoding: encoding,
    payload_bytes: message.bodySize,
  };
}

export async function readPeek(
  request: PeekRequest,
  policy: PeekPolicy,
  { get, isExchangeName, post }: PeekCalls,
): Promise<Omit<QueryResult, "executionTime">> {
  requirePeekAllowed(policy);
  const { vhost, queue, limit } = request;
  const check = await get("queue-check", { vhost, name: queue }).catch(async (error: unknown) => {
    throw (await isExchangeName(error)) ? refusedBeforeSend(peekOfExchange(vhost, queue)) : error;
  });
  requirePeekableQueue(request, check);
  if (check.type === "quorum") requireQuorumPeek(request, await get("feature-flags", {}));
  const messages = await post({ count: limit, truncate: RABBITMQ_BODY_PREFIX_BYTES });
  const tally = emptyTally();
  const rows = messages.map((message) => row(message, tally));
  const behind = messages.at(-1)?.behind ?? 0;
  const warnings = [
    ...(rows.length === 0 ? [{ message: PEEK_EMPTY }] : []),
    ...(behind === 0 ? [] : [{ message: peekBehind(behind, rows.length, limit) }]),
    ...tallyWarnings(tally),
  ];
  return {
    rows,
    fields: FIELDS,
    rowCount: rows.length,
    pagination: { limit, offset: 0, hasMore: false, totalReturned: rows.length, wasLimited: behind > 0 },
    ...(warnings.length === 0 ? {} : { warnings }),
  };
}
