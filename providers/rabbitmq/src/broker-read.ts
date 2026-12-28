/**
 * The console's reads of the broker itself, the requests with `read`: each answers a table from management GETs.
 *
 * Every read lists one virtual host or every one the user can list. Where the broker pages a listing it also sorts it
 * and matches the name; where it sends one whole (`management/routes.ts`), the rows are matched, ordered and cut here,
 * by the same rules: a name is a plain part, the letters A to Z in either case, and the order is the one the paged form has.
 *
 * What an answer leaves out is said, never shown as nothing:
 * - to a user with neither the monitoring nor the administrator tag the broker lists that user's own consumers,
 *   connections and channels alone, with no word of the rest, so the user's tags are asked and a warning says so;
 * - with its statistics off it refuses the consumers, and answers the connections as an empty list whatever is open
 *   (`management_agent.disable_metrics_collector`) or as rows without a figure (`management.disable_stats`), so an
 *   answer with no figure in it asks whether they are off (`statistics`) and a warning says what it does not prove;
 * - a figure of a queue or a node that the broker did not publish is null, never 0, and one warning names the columns
 *   with such a cell. A stream has no consumer capacity and no message bytes: those cells are null with no warning;
 * - the broker sorts a count it does not have as 0, which one more warning says;
 * - a result with fewer rows than matched says how many matched;
 * - a text a client chose, such as an MQTT topic filter, follows a payload's rule (`wordCell`), and warnings count the
 *   cells it changed.
 *
 * No agent and no MCP request reaches this module: their reader (`parseReadRequest`) refuses `read` as an unknown key.
 */
import {
  brokerFiguresNotPublished,
  emptyWithoutStatistics,
  figuresWithoutStatistics,
  ownRowsOnly,
  rowsNotShown,
  sortedAsZero,
  typedVhostRefused,
  VhostAccessError,
} from "./errors";
import { RABBITMQ_RESULT_BUDGET_BYTES } from "./limits";
import { type BrokerRow, brokerReadColumns, type RouteAnswers } from "./management/client";
import type { RouteParts } from "./management/routes";
import { DEFAULT_EXCHANGE_LABEL } from "./objects";
import { emptyTally, type RenderTally, wordCell } from "./render";
import type { BrokerReadKind, BrokerReadRequest } from "./request";
import { type QueryResult, tallyWarnings } from "./results";

type ListingRoute = {
  [R in keyof RouteAnswers]: RouteAnswers[R] extends { readonly items: readonly BrokerRow[] } | readonly BrokerRow[]
    ? R
    : never;
}[keyof RouteAnswers];

/** One GET of one route under the read's own signal. */
export type BrokerGet = <R extends keyof RouteAnswers>(route: R, parts: RouteParts) => Promise<RouteAnswers[R]>;

interface Reading {
  /** What the rows are, in a sentence. */
  readonly rows: string;
  /** The listing of one virtual host, and of every one the user can list. */
  readonly one: ListingRoute;
  readonly all: ListingRoute;
  /** For a listing the broker sends whole: the texts a name is matched in, and what the rows are ordered by. */
  readonly named?: (row: BrokerRow) => readonly unknown[];
  readonly order?: (row: BrokerRow) => readonly unknown[];
  /**
   * For a listing the broker answers in full only to a user with one of two tags, and from its statistics: a figure
   * that is null in every row of every virtual host's listing where the statistics are off.
   */
  readonly watched?: string;
  /** The columns whose null is a figure the broker did not publish. */
  readonly figures?: { readonly of: "queues" | "nodes"; readonly after: number };
}

/** A count as an order that puts the largest first, and a row with none last. */
const largest = (count: unknown): number => (typeof count === "number" ? -count : 1);

const READINGS: Readonly<Record<BrokerReadKind, Reading>> = {
  queues: {
    rows: "queues and streams",
    one: "queues-read",
    all: "queues-read-all",
    figures: { of: "queues", after: 4 },
  },
  exchanges: { rows: "exchanges", one: "exchanges-read", all: "exchanges-read-all" },
  bindings: {
    rows: "bindings",
    one: "bindings-read",
    all: "bindings-read-all",
    named: (row) => [row.source, row.destination],
    order: (row) => [row.vhost, row.source, row.destination, row.routing_key],
  },
  policies: {
    rows: "policies",
    one: "policies-read",
    all: "policies-read-all",
    named: (row) => [row.name],
    order: (row) => [row.vhost, row.name],
  },
  consumers: {
    rows: "consumers",
    one: "consumers-read",
    all: "consumers-read-all",
    named: (row) => [row.queue],
    order: (row) => [row.vhost, row.queue, row.connection ?? "", row.channel ?? 0],
    watched: "prefetch_count",
  },
  connections: {
    rows: "connections",
    one: "connections-read",
    all: "connections-read-all",
    named: (row) => [row.name],
    order: (row) => [largest(row.channels), row.name],
    watched: "channels",
  },
  channels: {
    rows: "channels",
    one: "channels-read",
    all: "channels-read-all",
    // The broker's own name for a channel, which its paged listing matches.
    named: (row) => [`${row.connection} (${row.channel})`],
    order: (row) => [largest(row.messages_unacknowledged), row.connection ?? "", row.channel ?? 0],
    watched: "messages_unacknowledged",
  },
  nodes: { rows: "nodes", one: "nodes", all: "nodes", order: (row) => [row.name], figures: { of: "nodes", after: 2 } },
};

/** What no broker counts of a stream. */
const NOT_OF_A_STREAM: ReadonlySet<string> = new Set(["consumer_capacity", "message_bytes"]);
/** The columns that name an exchange, whose empty name is the default exchange's. */
const EXCHANGE_NAMES: Partial<Record<BrokerReadKind, string>> = { exchanges: "name", bindings: "source" };

function compare(left: readonly unknown[], right: readonly unknown[]): number {
  for (const [index, value] of left.entries()) {
    const other = right[index];
    if (value !== other) return (value as string) < (other as string) ? -1 : 1;
  }
  return 0;
}

/** `text` with its letters A to Z in lower case and every other one as written, which is how the broker compares. */
const lowered = (text: string): string => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/** The rows of a listing the broker sent whole: matched and ordered as it does for a listing it pages, then cut. */
function kept(all: readonly BrokerRow[], reading: Reading, request: BrokerReadRequest) {
  const { named = () => [], order = () => [] } = reading;
  const part = request.name === undefined ? undefined : lowered(request.name);
  const matched = all
    .filter((row) => part === undefined || named(row).some((name) => lowered(String(name)).includes(part)))
    .map((row) => ({ row, by: order(row) }))
    .sort((left, right) => compare(left.by, right.by))
    .map(({ row }) => row);
  const items: BrokerRow[] = [];
  let bytes = 0;
  for (const row of matched.slice(0, request.limit)) {
    bytes += Buffer.byteLength(JSON.stringify(row));
    if (bytes > RABBITMQ_RESULT_BUDGET_BYTES) break;
    items.push(row);
  }
  return { filteredCount: matched.length, items };
}

/** The row as it is shown: its texts by the payload's rule, and the default exchange by its label. */
function shown(row: BrokerRow, exchange: string | undefined, tally: RenderTally): BrokerRow {
  return Object.fromEntries(
    Object.entries(row).map(([column, value]) => {
      if (typeof value !== "string") return [column, value];
      return [column, column === exchange && value === "" ? DEFAULT_EXCHANGE_LABEL : wordCell(value, tally)];
    }),
  );
}

export async function readBroker(
  request: BrokerReadRequest,
  get: BrokerGet,
): Promise<Omit<QueryResult, "executionTime">> {
  const { read, vhost, name, sort, limit } = request;
  const reading = READINGS[read];
  const listing = { limit, ...(sort === undefined ? {} : { sort }), ...(name === undefined ? {} : { name }) };
  const answer =
    vhost === undefined
      ? await get(reading.all, { listing })
      : await get(reading.one, { vhost, listing }).catch((error: unknown) => {
          throw error instanceof VhostAccessError ? typedVhostRefused(vhost) : error;
        });
  const { filteredCount, items } = "items" in answer ? answer : kept(answer, reading, request);
  const warnings: string[] = [];
  const { watched } = reading;
  if (watched !== undefined) {
    if (!(await get("whoami", {})).monitoring) warnings.push(ownRowsOnly(reading.rows));
    const empty = items.length === 0;
    // One virtual host's rows keep their figures with the statistics off, and a shovel's or an MQTT client's has none.
    const figureless = vhost === undefined && items.every((row) => row[watched] === null);
    if ((empty || figureless) && (await get("statistics", {})).off)
      warnings.push((empty ? emptyWithoutStatistics : figuresWithoutStatistics)(reading.rows));
  }
  const wasLimited = filteredCount > items.length;
  if (wasLimited) warnings.push(rowsNotShown(reading.rows, items.length, filteredCount, limit));
  const fields = brokerReadColumns(read);
  if (reading.figures !== undefined) {
    const unpublished = fields
      .slice(reading.figures.after)
      .filter((column) =>
        items.some((row) => row[column] === null && !(row.type === "stream" && NOT_OF_A_STREAM.has(column))),
      );
    if (sort !== undefined && unpublished.includes(sort)) warnings.push(sortedAsZero(sort));
    if (unpublished.length > 0) warnings.push(brokerFiguresNotPublished(reading.figures.of, unpublished));
  }
  const tally = emptyTally();
  const rows = items.map((row) => shown(row, EXCHANGE_NAMES[read], tally));
  const said = [...warnings.map((message) => ({ message })), ...tallyWarnings(tally)];
  return {
    rows,
    fields,
    rowCount: items.length,
    pagination: { limit, offset: 0, hasMore: false, totalReturned: items.length, wasLimited },
    ...(said.length === 0 ? {} : { warnings: said }),
  };
}
