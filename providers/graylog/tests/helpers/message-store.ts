/**
 * Messages in memory, read as Graylog reads them: `from` inside and `to` outside to the millisecond, ordered by time
 * and then by the order they came in, cut at `offset` and `limit`, which reach 10,000 together. A message that is
 * stored in two index sets is there twice at one place of the order, and which of the two comes first changes.
 */
import type { Send } from "../../src/client";
import { GraylogError } from "../../src/errors";
import { isoMillis } from "../../src/times";
import { answered, GREEN, searchAnswer, type SearchAsked, searchOf } from "./scripted";

export interface StoredMessage {
  readonly ms: number;
  readonly text: string;
  readonly index?: string;
  readonly fields?: Readonly<Record<string, unknown>>;
  /** Its place among those of its millisecond, where that is not the one it came in. */
  readonly order?: number;
  /** The bytes it takes in an answer. */
  readonly size?: number;
}

export interface MessageStore {
  /** A test may add some between two requests. */
  readonly messages: StoredMessage[];
  readonly send: Send;
  readonly searches: SearchAsked[];
  /** The state of its storage, which a test may change. */
  storage: unknown;
  /** How often the state was asked for. */
  states: number;
  /** `offset` and `limit` of each search so far. */
  windows(): (readonly [offset: number, limit: number])[];
}

export interface StoreLimits {
  /** How far a search reaches. */
  readonly reach?: number;
  /** The most bytes an answer may take before the client ends it. */
  readonly bytes?: number;
  /** The searches after which a read is taken to go on for ever. */
  readonly searches?: number;
}

export function messageStore(
  messages: readonly StoredMessage[],
  { reach = 10_000, bytes = 32 * 1_048_576, searches: most = 1_500 }: StoreLimits = {},
): MessageStore {
  const searches: SearchAsked[] = [];
  const stored = [...messages];
  let turn = 0;
  const store: MessageStore = {
    messages: stored,
    searches,
    storage: GREEN,
    states: 0,
    windows: () => searches.map(({ type }) => [type.offset as number, type.limit as number]),
    async send(request) {
      if (request.route === "storage") {
        store.states += 1;
        if (store.storage instanceof Error) throw store.storage;
        return answered(store.storage);
      }
      const asked = searchOf(request);
      searches.push(asked);
      if (searches.length > most) throw new Error(`The read goes on after ${most} searches`);
      const { offset, limit, sort } = asked.type as never as {
        readonly offset: number;
        readonly limit: number;
        readonly sort: readonly [{ readonly order: string }];
      };
      if (offset + limit > reach) throw new Error(`The search reaches ${offset + limit}, more than ${reach}`);
      const [from, to] = [Date.parse(asked.from), Date.parse(asked.to)];
      turn += 1;
      const placed = stored.map((each, at) => ({ each, order: each.order ?? at, copy: (at * 7 + turn * 3) % 5 }));
      const sign = sort[0].order === "ASC" ? 1 : -1;
      const inside = placed
        .filter(({ each: { ms } }) => ms >= from && ms < to)
        .sort((a, b) => sign * (a.each.ms - b.each.ms || a.order - b.order) || a.copy - b.copy)
        .map(({ each, order }) => ({ ...each, order }));
      const page = inside.slice(offset, offset + limit);
      const size = page.reduce((sum, each) => sum + (each.size ?? 300), 500);
      if (size > bytes) throw new GraylogError("byte-budget-refusal", "The answer is larger than 32 MiB.");
      const result = {
        messages: page.map(({ ms, text, index = "graylog_0", fields = {}, order }) => ({
          index,
          message: { _id: `id-${ms}-${order}`, timestamp: isoMillis(ms), message: text, ...fields },
        })),
        total_results: inside.length,
      };
      return answered(searchAnswer(request, result), size);
    },
  };
  return store;
}
