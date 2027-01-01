/** What a result says beside its rows. */
import type { Warning } from "@libredb/provider-sdk/calls";
import type { Scope } from "./search";
import type { StorageWord } from "./storage";
import { isoMillis, isoSeconds } from "./times";

const counted = (count: number): string => count.toLocaleString("en-US");

export const STORAGE_RED =
  "The storage behind Graylog reports its state as red: a part of it does not answer, so messages may be missing here.";
const STORAGE_UNKNOWN =
  "Graylog does not tell this sign-in the state of its storage, so whether messages are missing is not known.";

const noRange = (start: number, end: number): string =>
  `No range is written, so the last hour is read, from ${isoSeconds(start)} to ${isoSeconds(end)}. Write another in the first line, such as # since=6h.`;

const noMessage = (start: number, end: number): string =>
  `The server answers no matching message between ${isoSeconds(start)} and ${isoSeconds(end)}.`;

const FILTERS_TIME =
  'The query\'s own filter on timestamp counts too. Graylog reads a time there as "2026-12-20 23:00:00.000".';

/** What a result says of the range it reads, on its first page: `empty` where no message matches. */
export function aboutRange(
  { query, start, end, rangeStated }: Scope & { readonly rangeStated: boolean },
  storage: StorageWord,
  empty: boolean,
): readonly string[] {
  const said: string[] = [];
  if (storage === "red") said.push(STORAGE_RED);
  if (storage === "unknown") said.push(STORAGE_UNKNOWN);
  if (!rangeStated) said.push(noRange(start, end));
  // With a part of the storage gone, whether nothing matches is not known.
  if (empty && storage !== "red") {
    if (rangeStated) said.push(noMessage(start, end));
    if (query.includes("timestamp:")) said.push(FILTERS_TIME);
  }
  return said;
}

/** A page is asked for by the text of its query alone, so which run the messages above it are of is not known. */
export const newestRun = (start: number, end: number): string =>
  `This page goes on in the newest run of this query, from ${isoSeconds(start)} to ${isoSeconds(end)}. If the messages above it are of an earlier run, as in another tab, run the query again.`;

export const cutByLimit = (limit: number): string =>
  `The first ${limit === 1 ? "message is" : `${counted(limit)} messages are`} shown, as limit says, and more match. Raise limit, or leave it out to page through them.`;

/** One millisecond alone fills what a search may pass over, so what else stands there cannot be asked for. */
export const crowded = (ms: number, most: number): string =>
  `A search reaches at most ${counted(most)} messages of one millisecond, and more stand at ${isoMillis(ms)}, so some of them are missing here. Narrow the query to see them.`;

export const wholeReadCut = (read: number): string =>
  `The first ${read === 1 ? "message is" : `${counted(read)} messages are`} read, the most one call takes, and more match. Read the rest with a narrower range.`;

/** `mostShown` is the most groups `limit` can ask for here. */
export const groupsCut = (shown: number, all: number, mostShown: number): string =>
  `The ${shown === 1 ? "group with the most messages is" : `${counted(shown)} groups with the most messages are`} shown, of ${counted(all)}. ${
    shown < mostShown ? "Raise limit to see more." : "Narrow the query to see the others."
  }`;

/** The storage counts groups in each of its parts and joins the longest lists, so a list that is cut is an estimate. */
export const groupsUnread = (read: number, take?: "fewer figures" | "a longer step"): string =>
  `There ${read === 1 ? "is more than one group" : `are more than ${counted(read)} groups`} here, so figures can be too low and a larger group can be missing. Narrow the query${take === undefined ? "" : `, or take ${take}`}.`;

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
