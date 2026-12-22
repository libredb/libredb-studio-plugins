/**
 * The console's reads of the broker itself, the requests with `read`: each one a management GET, answered as a table.
 *
 * `"queues"` lists queues and streams with their figures, of one virtual host or of every one the user can list, by
 * name or fullest first, so a queue past the tree's first page can be found. It reads the broker's statistics, the one
 * listing that holds consumers and rates.
 *
 * A figure the broker did not publish is null, never 0, and one warning names the columns with such a cell. A stream
 * has no consumer capacity and no message bytes, so those cells are null with no warning. The broker sorts a count it
 * does not have as 0, which one more warning says. A result with fewer rows than matched says how many matched.
 *
 * No agent and no MCP request reaches this module: their reader (`parseReadRequest`) refuses `read` as an unknown key.
 */
import { brokerFiguresNotPublished, queuesNotShown, sortedAsZero } from "./errors";
import type { QueueReadRow, RouteAnswers } from "./management/client";
import type { RouteParts } from "./management/routes";
import type { BrokerReadRequest } from "./request";
import type { QueryResult } from "./results";

/** The routes a broker read may ask, and one GET of one of them under the read's own signal. */
export type BrokerReadRoute = "queues-read" | "queues-read-all";
export type BrokerGet = <R extends BrokerReadRoute>(route: R, parts: RouteParts) => Promise<RouteAnswers[R]>;

/** The columns that hold a queue's own facts, then its figures, each read from the decoded row. */
const QUEUE_FACTS: readonly (readonly [column: string, read: (row: QueueReadRow) => unknown])[] = [
  ["vhost", (row) => row.vhost],
  ["name", (row) => row.name],
  ["type", (row) => row.type],
  ["state", (row) => row.state],
];
const QUEUE_FIGURES: readonly (readonly [column: string, read: (row: QueueReadRow) => number | null])[] = [
  ["messages", (row) => row.messages],
  ["messages_ready", (row) => row.messagesReady],
  ["messages_unacknowledged", (row) => row.messagesUnacknowledged],
  ["consumers", (row) => row.consumers],
  ["consumer_capacity", (row) => row.consumerCapacity],
  ["message_bytes", (row) => row.messageBytes],
  ["publish_per_second", (row) => row.publishRate],
  ["deliver_per_second", (row) => row.deliverRate],
  ["acknowledge_per_second", (row) => row.acknowledgeRate],
];
/** What no broker counts of a stream. */
const NOT_OF_A_STREAM: ReadonlySet<string> = new Set(["consumer_capacity", "message_bytes"]);

export async function readBroker(
  request: BrokerReadRequest,
  get: BrokerGet,
): Promise<Omit<QueryResult, "executionTime">> {
  const listing = {
    sort: request.sort,
    limit: request.limit,
    ...(request.name === undefined ? {} : { name: request.name }),
  };
  const { filteredCount, items } =
    request.vhost === undefined
      ? await get("queues-read-all", { listing })
      : await get("queues-read", { vhost: request.vhost, listing });
  const unpublished = QUEUE_FIGURES.filter(([column, read]) =>
    items.some((row) => read(row) === null && !(row.type === "stream" && NOT_OF_A_STREAM.has(column))),
  ).map(([column]) => column);
  const wasLimited = filteredCount > items.length;
  const warnings = [
    ...(wasLimited ? [queuesNotShown(items.length, filteredCount)] : []),
    ...(unpublished.includes(request.sort) ? [sortedAsZero(request.sort)] : []),
    ...(unpublished.length === 0 ? [] : [brokerFiguresNotPublished(unpublished)]),
  ].map((message) => ({ message }));
  const columns = [...QUEUE_FACTS, ...QUEUE_FIGURES];
  return {
    rows: items.map((row) => Object.fromEntries(columns.map(([column, read]) => [column, read(row)]))),
    fields: columns.map(([column]) => column),
    rowCount: items.length,
    pagination: { limit: request.limit, offset: 0, hasMore: false, totalReturned: items.length, wasLimited },
    ...(warnings.length === 0 ? {} : { warnings }),
  };
}
