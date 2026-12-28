/**
 * What a run cost, which the API states with each answer: the requests, the items they evaluated and the units they
 * were billed as. A read is billed by what it evaluates and not by what it answers, so the two are said together. No
 * sentence here names a key, a token or a value.
 */
import type { JsonObject } from "./client";

export interface RunShape {
  readonly rows: number;
  readonly partiql: boolean;
  readonly writes: boolean;
}

export interface Usage {
  /** Takes the figures of one answer. */
  count(answer: JsonObject): void;
  /** How many answers were counted. */
  requests(): number;
  /** The sentence about the whole run, or undefined where one request evaluated what it answered. */
  notice(run: RunShape): string | undefined;
  /** The same of a count, whose one row holds the figures: undefined for one request. */
  countNotice(): string | undefined;
}

const counted = (count: number, one: string): string =>
  `${count.toLocaleString("en-US", { maximumFractionDigits: 1 })} ${one}${count === 1 ? "" : "s"}`;

export function createUsage(): Usage {
  let requests = 0;
  /** Undefined until a server states one: a figure nobody stated is not zero. */
  let scanned: number | undefined;
  let units: number | undefined;
  const billed = (): string => (units === undefined ? "" : `, for ${counted(units, "read unit")}`);
  return {
    count({ ScannedCount: evaluated, ConsumedCapacity: consumed }) {
      requests += 1;
      if (typeof evaluated === "number") scanned = (scanned ?? 0) + evaluated;
      const { CapacityUnits: stated } = (consumed ?? {}) as { readonly CapacityUnits?: unknown };
      if (typeof stated === "number") units = (units ?? 0) + stated;
    },
    requests: () => requests,
    notice({ rows, partiql, writes }) {
      if (writes) return units === undefined ? undefined : `The write used ${counted(units, "write unit")}.`;
      const costly = requests > 1 || (scanned !== undefined && scanned > rows) || (partiql && units !== undefined);
      if (!costly) return undefined;
      const answered =
        scanned === undefined
          ? `answered ${counted(rows, "item")}`
          : `evaluated ${counted(scanned, "item")} and answered ${rows.toLocaleString("en-US")}`;
      return `${counted(requests, "request")} ${answered}${billed()}.`;
    },
    countNotice: () =>
      requests > 1
        ? `${counted(requests, "request")} evaluated ${counted(scanned ?? 0, "item")}${billed()}.`
        : undefined,
  };
}
