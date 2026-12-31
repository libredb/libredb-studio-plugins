/**
 * The keys under a prefix with their values, a part at a time: the names behind the last one told, and then the values
 * of as many of them as one request takes.
 *
 * One key that cannot be shown does not end the read. Where an answer is too large or holds the connection's token, half
 * of its keys are asked for again, until the one is found, and that one stands as a row without a value.
 */
import { entriesIn, isThere } from "./answers";
import type { Answer, Send } from "./client";
import { isHoldingToken, isTooLarge, TotalReached } from "./errors";
import { mayBeReplaced } from "./keys";
import { namesBehind } from "./level";
import { CUT, DENIED, HOLDS_TOKEN, NO_TEXT, TOO_LARGE, wholeNotice } from "./notices";
import type { Reading, Row } from "./pages";
import { READ_KEYS } from "./requests";
import { unreadRow, valueRow } from "./rows";
import { bytesOf, shownData } from "./values";

/** The most names one part takes. */
const MAX_NAMES = 50_000;
/** What the answers of one part, or its rows in memory, come to when the next part goes on. */
const PART_BYTES = 16 * 1_048_576;
/** About what a row takes beside its texts. */
export const ROW_WEIGHT = 400;

export interface KeysAsked {
  readonly prefix: string;
  readonly base64: boolean;
  readonly stale: boolean;
}

/** What an answer that cannot be shown is told with, or undefined for a failure of the read itself. */
function noticeOf(error: unknown): string | undefined {
  if (isTooLarge(error)) return TOO_LARGE;
  return isHoldingToken(error) ? HOLDS_TOKEN : undefined;
}

/** The reading of the keys behind `after`, whose first request asks for `most` of them. */
export function readKeys(asked: KeysAsked, after?: string, most = READ_KEYS): Reading {
  const { prefix, base64, stale } = asked;
  return async (send, count) => {
    const { names, more, whole } = await namesBehind(send, { prefix, after, stale }, Math.min(count, MAX_NAMES));
    const notices = new Set(wholeNotice(whole));
    const rows: Row[] = [];
    const unread = (key: string, notice: string): void => {
      notices.add(notice);
      rows.push(unreadRow(key));
    };
    let weight = 0;
    let arrived = 0;
    let at = 0;
    let size = most;
    /**
     * Reads the next `size` keys, and answers whether the part may go on. Where the run may take no more answers it may
     * not: the rows that were read stand, and the next run goes on behind them. An answer is let go of with this call,
     * so what is held of a value is its cell.
     */
    const read = async (): Promise<boolean> => {
      const keys = names.slice(at, at + size);
      let answer: Answer;
      try {
        answer = await send({ name: "read", keys, stale });
      } catch (error) {
        if (error instanceof TotalReached && at > 0) return false;
        const notice = noticeOf(error);
        if (notice === undefined) throw error;
        if (keys.length === 1) {
          unread(keys[0] as string, notice);
          at += 1;
        }
        size = Math.ceil(keys.length / 2);
        return true;
      }
      const found = new Map(entriesIn(answer.body).map((entry) => [entry.key, entry]));
      for (const key of keys) {
        const entry = found.get(key);
        weight += ROW_WEIGHT + 2 * key.length;
        if (entry === undefined) unread(key, DENIED);
        else if (isThere(entry)) {
          const shown = shownData(bytesOf(entry.value), base64);
          if (shown.cut) notices.add(CUT);
          weight += 2 * shown.value.length;
          rows.push(valueRow(entry, shown));
        } else if (mayBeReplaced(key)) unread(key, NO_TEXT);
        // Any other key is gone since it was listed.
      }
      arrived += answer.bytes;
      at += keys.length;
      // Twice as many keys fit then, if their values are like these.
      if (answer.bytes < PART_BYTES) size = Math.min(READ_KEYS, size * 2);
      return true;
    };
    let goesOn = true;
    // oxlint-disable-next-line no-await-in-loop -- one request after another is what bounds the answers in memory.
    while (goesOn && at < names.length && Math.max(weight, arrived) < PART_BYTES) goesOn = await read();
    const next = more || at < names.length ? readKeys(asked, names[at - 1], size) : undefined;
    return { rows, next, notices: [...notices], whole, weight };
  };
}

/** The reading of the names alone behind `after`. */
export function readNames(
  asked: { readonly prefix: string; readonly separator?: string; readonly stale: boolean },
  after?: string,
): Reading {
  return async (send, count) => {
    const { names, more, whole } = await namesBehind(send, { ...asked, after }, Math.min(count, MAX_NAMES));
    return {
      rows: names.map((name) => [name]),
      next: more ? readNames(asked, names.at(-1)) : undefined,
      notices: wholeNotice(whole),
      whole,
      weight: names.reduce((sum, name) => sum + 100 + 2 * name.length, 0),
    };
  };
}
