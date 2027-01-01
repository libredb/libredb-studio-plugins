/** What a result says beside its rows. */
import type { Warning } from "@libredb/provider-sdk/calls";
import { isOpenEnd, isOpenStart } from "./ranges";
import type { Range } from "./request";
import { isoNanos, isoSeconds } from "./times";

const counted = (count: number): string => count.toLocaleString("en-US");

/** A range as a sentence says it. A query may state one that has no beginning or no end. */
function period(range: Range, [from, to]: readonly [string, string] = ["from", "to"]): string {
  if (isOpenStart(range)) return `before ${isoSeconds(range.end)}`;
  if (isOpenEnd(range)) return `from ${isoSeconds(range.start)} on`;
  return `${from} ${isoSeconds(range.start)} ${to} ${isoSeconds(range.end)}`;
}

export const noRange = (range: Range): string =>
  `No range is written, so the last hour is read, ${period(range)}. Write another in the first line, such as # since=6h.`;

/** `counts` is whether a filter of the query may narrow the range the first line states. */
export const noLine = (range: Range, counts: boolean, what: "matching line" | "row" = "matching line"): string =>
  `The server answers no ${what} ${period(range, ["between", "and"])}.${counts ? " The query's own _time filter counts too." : ""}`;

/** A page is asked for by the text of its query alone, so which run the lines above it are of is not known. */
export const newestRun = (range: Range): string =>
  `This page goes on in the newest run of this query, ${period(range)}. If the lines above it are of an earlier run, as in another tab, run the query again.`;

export const cutByLimit = (limit: number): string =>
  `The first ${limit === 1 ? "line is" : `${counted(limit)} lines are`} shown, as limit says, and more match. Raise limit, or leave it out to page through them.`;

/** One nanosecond alone fills an answer, so what else stands there cannot be asked for. */
export const crowded = (ns: bigint, most: number): string =>
  `One request asks for at most ${counted(most)} lines, and as many or more stand at ${isoNanos(ns)}, so some of them may be missing here. Narrow the query to see them.`;

/**
 * What an answer of a part of the storage says. `partial` is undefined where the server does not tell, and `allowed` is
 * whether the query allows such an answer.
 */
export function partOfStorage(
  partial: boolean | undefined,
  allowed: boolean,
  what: "lines" | "rows",
): readonly string[] {
  if (partial === true) {
    return [
      `Part of the server's storage did not answer, so ${what} may be missing here. The query's own options allow such an answer.`,
    ];
  }
  if (partial === false || !allowed) return [];
  return [
    "The query's own options allow an answer from a part of the storage, and this server does not say whether this is one.",
  ];
}

const firstRows = (shown: number): string => `The first ${shown === 1 ? "row is" : `${counted(shown)} rows are`} shown`;

/** `rowsBy` is the pipe that made rows of the lines: some do so only as they are written. */
export function rowsCut(shown: number, rowsBy: string): string {
  const cut = `${firstRows(shown)}, and there are more. Choose them with | sort by and | limit, or narrow the query.`;
  if (rowsBy === "fields" || rowsBy === "keep") {
    return `${cut} Keep _time among the fields to read every line page by page.`;
  }
  if (rowsBy === "unpack_json" || rowsBy === "unpack_logfmt") {
    return `${cut} Write keep_original_fields behind | ${rowsBy} to read every line page by page.`;
  }
  return cut;
}

export const rowsCutByLimit = (shown: number): string => `${firstRows(shown)}, as limit says, and there are more.`;

export const stepsCut = (shown: number, all: number): string =>
  `The first ${shown === 1 ? `row of ${counted(all)} is` : `${counted(shown)} of ${counted(all)} rows are`} shown, as limit says.`;

export const seriesCut = (shown: number, all: number): string =>
  `The first ${counted(shown)} of ${counted(all)} series are shown: a table holds 1,000 columns and 250,000 cells. Take fewer series with | stats by, or a longer step.`;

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
