/** What a result says beside its rows. */
import type { Warning } from "@libredb/provider-sdk/calls";
import { isoNanos, isoSeconds } from "./times";

const counted = (count: number): string => count.toLocaleString("en-US");

export const noRange = (start: bigint, end: bigint): string =>
  `No range is written, so the last hour is read, from ${isoSeconds(start)} to ${isoSeconds(end)}. Write another in the first line, such as # since=6h.`;

export const noLine = (start: bigint, end: bigint): string =>
  `No line matches between ${isoSeconds(start)} and ${isoSeconds(end)}.`;

export const cutByLimit = (limit: number): string =>
  `The first ${limit === 1 ? "line is" : `${counted(limit)} lines are`} shown, as limit says, and more match. Raise limit, or leave it out to page through them.`;

/** One nanosecond alone fills an answer, so what else stands there cannot be asked for. */
export const crowded = (ns: bigint, most: number): string =>
  `The server brings at most ${counted(most)} line${most === 1 ? "" : "s"} at once, and as many or more stand at ${isoNanos(ns)}, so some of them may be missing here. Narrow the query to see them.`;

export const rowsCut = (shown: number, all: number): string =>
  `The first ${shown === 1 ? `row of ${counted(all)} is` : `${counted(shown)} of ${counted(all)} rows are`} shown, as limit says.`;

export const seriesCut = (shown: number, all: number): string =>
  `The first ${counted(shown)} of ${counted(all)} series are shown: a table holds 1,000 columns and 250,000 cells. Take fewer series with sum by, or a longer step.`;

export interface Notices {
  add(...messages: readonly string[]): void;
  /** What was added since the last time and never said before, as the member of an answer that holds it. */
  take(): { readonly warnings?: readonly Warning[] };
}

export function createNotices(): Notices {
  const said = new Set<string>();
  let waiting: Warning[] = [];
  return {
    add(...messages) {
      for (const message of messages) {
        if (!said.has(message)) waiting.push({ message });
        said.add(message);
      }
    },
    take() {
      const warnings = waiting;
      waiting = [];
      return warnings.length === 0 ? {} : { warnings };
    },
  };
}
