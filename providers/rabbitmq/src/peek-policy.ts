/**
 * The gate of a peek (`peek.ts`), the one request that changes anything on the broker: it hands a queue's first messages
 * out and puts them back, so they are marked redelivered. A person allows it on a connection of their own, and a queue
 * is peeked at only where putting a message back was measured to lose none and to keep none from its consumers.
 *
 * In order, the first two before anything is sent:
 * 1. the connection's Broker operations, "off" where the connection does not hold the field;
 * 2. its read-only mode;
 * 3. what the broker says of the queue: a stream is read without a peek; the broker itself refuses an exclusive queue;
 *    a queue with a single active consumer has one to keep its messages in order, which a peek would break (the broker
 *    refuses a quorum one, not a classic one); a quorum queue whose delayed retry takes in every message put back would
 *    hide the peeked ones from their consumers; one with a delivery limit of 0 would drop its messages at the first
 *    peek the broker cannot finish; one without a majority of its members never answers a peek, which would run until
 *    Studio cuts it (measured on 4.4.1); any other type is unknown;
 * 4. for a quorum queue, the feature flag `rabbitmq_4.4.0`, which the broker enables only once every node runs 4.4.
 *    A message the broker cannot convert to AMQP 0-9-1 ends a peek as a failed delivery of it and of those before it,
 *    and past its delivery limit the queue drops them. On 4.2.9 and 4.3.6 a message with an AMQP 1.0 application
 *    property of type uuid is enough, at the 21st peek with the default limit. On 4.4.1, of 160 shapes sent, only two did so, neither of which
 *    AMQP 1.0 lets a client send: a footer key that does not start with "x-" and a described value as an application
 *    property. The broker answers such a peek with 500, and its sentence says not to repeat it. A classic queue has no
 *    delivery limit and lost nothing on any of the three.
 *
 * Agent mode and MCP never reach it: their reader (`parseReadRequest`) knows neither `queue` nor `peek`.
 */
import type { ConfirmationConnection } from "@libredb/provider-sdk/calls";
import type { BrokerOperations } from "./connection-options";
import {
  PEEK_OFF,
  PEEK_READ_ONLY,
  peekOfDelayedRetry,
  peekOfExclusive,
  peekOfOtherType,
  peekOfQuorum,
  peekOfSingleActiveConsumer,
  peekOfStream,
  peekOfUnavailable,
  peekOfZeroDeliveryLimit,
  refusedBeforeSend,
} from "./errors";
import type { FeatureFlag, QueueCheck } from "./management/client";
import type { PeekRequest } from "./request";

/** What is known of a connection's gate. */
interface PeekStance {
  /** "untold" where the confirmation reader is not told the field, which is then left to the run. */
  readonly operations: BrokerOperations | "untold";
  /** The connection's read-only mode (`refuseWrites` in the open's policy). */
  readonly readOnly: boolean;
}

/** The gate of an open session, which has read the field. */
export interface PeekPolicy extends PeekStance {
  readonly operations: BrokerOperations;
}

/**
 * The gate of the connection a confirmation reader is told of, as its open would read it. It refuses nothing: a word
 * the open refuses allows no peek here.
 */
export function peekStanceOf({ readOnly, fields, withheld }: ConfirmationConnection): PeekStance {
  if (withheld.includes("brokerOperations")) return { operations: "untold", readOnly };
  return { operations: fields.brokerOperations === "peek" ? "peek" : "off", readOnly };
}

/**
 * Steps 1 and 2: the sentence a peek is refused with, or undefined where the connection allows one. Any word but the
 * two is refused as "off", so a field handed on unread allows no peek.
 */
export function refusePeek({ operations, readOnly }: PeekStance): string | undefined {
  if (operations !== "peek" && operations !== "untold") return PEEK_OFF;
  return readOnly ? PEEK_READ_ONLY : undefined;
}

/** Steps 1 and 2 of a run: throws before anything is sent. */
export function requirePeekAllowed(policy: PeekPolicy): void {
  const sentence = refusePeek(policy);
  if (sentence !== undefined) throw refusedBeforeSend(sentence);
}

/** The delayed retry types that leave a message put back where it was. */
const RETRIES_THAT_KEEP: ReadonlySet<unknown> = new Set([undefined, "disabled", "failed"]);

/** Step 3: throws for a queue that must not be peeked at. */
export function requirePeekableQueue({ vhost, queue }: PeekRequest, check: QueueCheck): void {
  if (check.type === "stream") throw refusedBeforeSend(peekOfStream(vhost, queue));
  if (check.type !== "classic" && check.type !== "quorum") throw refusedBeforeSend(peekOfOtherType(queue));
  if (check.exclusive === true) throw refusedBeforeSend(peekOfExclusive(queue));
  if (check.arguments["x-single-active-consumer"] === true) throw refusedBeforeSend(peekOfSingleActiveConsumer(queue));
  if (check.type === "classic") return;
  if (check.state === "minority" || check.state === "down") throw refusedBeforeSend(peekOfUnavailable(queue));
  const limits = [check.arguments["x-delivery-limit"], check.effectivePolicyDefinition["delivery-limit"]];
  if (limits.includes(0)) throw refusedBeforeSend(peekOfZeroDeliveryLimit(queue));
  const retries = [check.arguments["x-delayed-retry-type"], check.effectivePolicyDefinition["delayed-retry-type"]];
  if (!retries.every((retry) => RETRIES_THAT_KEEP.has(retry))) throw refusedBeforeSend(peekOfDelayedRetry(queue));
}

/** Step 4: throws unless the broker reports the flag of a cluster whose every node runs 4.4 or later. */
export function requireQuorumPeek({ queue }: PeekRequest, flags: readonly FeatureFlag[]): void {
  if (!flags.some((flag) => flag.name === "rabbitmq_4.4.0" && flag.state === "enabled"))
    throw refusedBeforeSend(peekOfQuorum(queue));
}
