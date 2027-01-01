/**
 * Lines in memory, read as Loki reads them: `start` inside and `end` outside, the newest or the oldest first, cut at
 * `limit` without a word, and grouped by stream, so the order between streams is lost.
 */
import type { Send } from "../../src/client";
import type { ApiRequest } from "../../src/routes";
import { answered, refused } from "./scripted";

export interface StoredLine {
  readonly ns: bigint;
  readonly line: string;
  readonly stream?: Readonly<Record<string, string>>;
}

export interface LogStore {
  /** The lines; a test may add some between two requests. */
  readonly lines: StoredLine[];
  readonly send: Send;
  readonly requests: ApiRequest[];
  /** The limit of each request so far. */
  limits(): number[];
}

export interface StoreLimits {
  /** The most lines a request may ask for. */
  readonly entries?: number;
  /** The most characters of lines one answer may hold: more are refused where the first 128 lines hold more already. */
  readonly characters?: number;
  /** Whether a full answer of several streams leaves out lines between its first and its last. */
  readonly sparse?: boolean;
  /** Whether a window that begins at the last line of a stream is answered without the lines of that nanosecond. */
  readonly endsOpen?: boolean;
}

const groupOf = ({ stream }: StoredLine): string => JSON.stringify(stream);

/**
 * `limit` of the lines: the first, and of the others two of every three, as long as enough are left. Where the lines
 * are of several streams, the answer holds two of them or more.
 */
function sparseCut(lines: readonly StoredLine[], limit: number): readonly StoredLine[] {
  if (lines.length <= limit || new Set(lines.map(groupOf)).size === 1) return lines.slice(0, limit);
  const spare = lines.length - limit;
  const kept = lines.filter((_, at) => at % 3 !== 1 || (at + 2) / 3 > spare).slice(0, limit);
  const [first] = kept;
  const other = lines.find((each) => first !== undefined && groupOf(each) !== groupOf(first));
  const single = new Set(kept.map(groupOf)).size === 1;
  return single && limit > 1 && other !== undefined ? [...kept.slice(0, -1), other] : kept;
}

export function logStore(
  lines: readonly StoredLine[],
  { entries = 5_000, characters = Number.POSITIVE_INFINITY, sparse = false, endsOpen = false }: StoreLimits = {},
): LogStore {
  const requests: ApiRequest[] = [];
  const stored = [...lines];
  return {
    lines: stored,
    requests,
    limits: () => requests.map(({ params }) => Number(params?.limit)),
    async send(request) {
      // No read of a test takes as many: one that goes on for ever fails here instead of hanging.
      if (requests.length >= 20_000) throw new Error("the read has no end");
      requests.push(request);
      const { start = "", end = "", limit = "", direction } = request.params ?? {};
      if (Number(limit) > entries) {
        const said = `max entries limit per query exceeded, limit > max_entries_limit_per_query (${limit} > ${entries})\n`;
        throw refused(400, request.route, said);
      }
      const from = BigInt(start);
      const lasts = new Map<string, bigint>();
      for (const each of stored) {
        const last = lasts.get(groupOf(each));
        if (last === undefined || each.ns > last) lasts.set(groupOf(each), each.ns);
      }
      const isOpen = (each: StoredLine) =>
        endsOpen && each.ns === from && from % BigInt(1_000_000) === BigInt(0) && lasts.get(groupOf(each)) === from;
      const inside = stored.filter((each) => each.ns >= from && each.ns < BigInt(end) && !isOpen(each));
      const sign = direction === "forward" ? BigInt(1) : -BigInt(1);
      const sorted = inside.toSorted((a, b) => Number((a.ns - b.ns) * sign));
      const cut = sparse ? sparseCut(sorted, Number(limit)) : sorted.slice(0, Number(limit));
      const held = (lines: readonly StoredLine[]) => lines.reduce((sum, { line }) => sum + line.length, 0);
      if (held(cut) > characters) {
        if (held(cut.slice(0, 128)) <= characters) throw refused(504, request.route, "request timed out\n");
        const said = "rpc error: code = ResourceExhausted desc = trying to send message larger than max (9 vs. 4)\n";
        throw refused(500, request.route, said);
      }
      const streams = new Map<string, { stream: object; values: unknown[] }>();
      for (const { ns, line, stream = { app: "shop" } } of cut) {
        const key = JSON.stringify(stream);
        const group = streams.get(key) ?? { stream, values: [] };
        streams.set(key, group);
        group.values.push([String(ns), line]);
      }
      return answered({ resultType: "streams", result: [...streams.values()] });
    },
  };
}
