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
  readonly metadata?: Readonly<Record<string, string>>;
  readonly parsed?: Readonly<Record<string, string>>;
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
  /** The most characters of lines the server's parts hand over at once. */
  readonly characters?: number;
}

export function logStore(
  lines: readonly StoredLine[],
  { entries = 5_000, characters = Number.POSITIVE_INFINITY }: StoreLimits = {},
): LogStore {
  const requests: ApiRequest[] = [];
  const stored = [...lines];
  return {
    lines: stored,
    requests,
    limits: () => requests.map(({ params }) => Number(params?.limit)),
    async send(request) {
      requests.push(request);
      const { start = "", end = "", limit = "", direction } = request.params ?? {};
      if (Number(limit) > entries) {
        const said = `max entries limit per query exceeded, limit > max_entries_limit_per_query (${limit} > ${entries})\n`;
        throw refused(400, request.route, said);
      }
      const inside = stored.filter(({ ns }) => ns >= BigInt(start) && ns < BigInt(end));
      const sign = direction === "forward" ? 1n : -1n;
      const cut = inside.toSorted((a, b) => Number((a.ns - b.ns) * sign)).slice(0, Number(limit));
      if (cut.reduce((sum, { line }) => sum + line.length, 0) > characters) {
        const said = "rpc error: code = ResourceExhausted desc = trying to send message larger than max (9 vs. 4)\n";
        throw refused(500, request.route, said);
      }
      const streams = new Map<string, { stream: object; values: unknown[] }>();
      for (const { ns, line, stream = { app: "shop" }, metadata, parsed } of cut) {
        const key = JSON.stringify(stream);
        const group = streams.get(key) ?? { stream, values: [] };
        streams.set(key, group);
        const labels = {
          ...(metadata === undefined ? {} : { structuredMetadata: metadata }),
          ...(parsed === undefined ? {} : { parsed }),
        };
        group.values.push([String(ns), line, labels]);
      }
      return answered({ resultType: "streams", result: [...streams.values()] });
    },
  };
}
