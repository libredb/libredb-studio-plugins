/**
 * The stored entries of a topic as they are when a read begins: its ledgers in their order, each with its last entry.
 * The read ends there, so messages that arrive later are not part of it, and a place in it is found by its number and
 * never by counting again.
 */
import { listOf, memberOf, ONE, wholeOf } from "./answer";
import { notPulsar } from "./errors";
import type { MessageId } from "./request";

/** A ledger that holds at least one entry. Entries are counted from 0. */
export interface Ledger {
  readonly id: bigint;
  readonly last: bigint;
}

/** The ledgers with an entry, the oldest first, up to the last entry that was stored when the read began. */
export type Span = readonly Ledger[];

/** The next message of a read. */
export interface Place {
  /** The number of its ledger in the span. */
  readonly at: number;
  readonly entry: bigint;
  /** How many messages of the entry come before it. */
  readonly skip: number;
}

const ZERO = BigInt(0);
/** What a ledger of a span takes in memory. */
export const LEDGER_BYTES = 128;

const CONFIRMED = /^(-?\d{1,19}):(-?\d{1,19})$/;

/** The span in the answer to `internalStats`, whose list says 0 entries for the ledger that is written to. */
export function spanOf(stats: unknown): Span {
  const confirmed = memberOf(stats, "lastConfirmedEntry");
  const [, ledger, entry] = (typeof confirmed === "string" && CONFIRMED.exec(confirmed)) || [];
  if (ledger === undefined || entry === undefined) throw notPulsar();
  const [endLedger, endEntry] = [BigInt(ledger), BigInt(entry)];
  return listOf(memberOf(stats, "ledgers")).flatMap((each) => {
    const id = wholeOf(memberOf(each, "ledgerId"));
    const entries = wholeOf(memberOf(each, "entries"));
    if (id === undefined || id > endLedger) return [];
    const last = id === endLedger ? endEntry : (entries ?? ZERO) - ONE;
    return last < ZERO ? [] : [{ id, last }];
  });
}

/** The first place of the ledger `at` or, where there is none, undefined. */
export const startOfLedger = (span: Span, at: number): Place | undefined =>
  at < span.length ? { at, entry: ZERO, skip: 0 } : undefined;

/** The place of the entry behind `place`. */
export function placeBehind(span: Span, { at, entry }: Place): Place | undefined {
  const { last } = span[at] as Ledger;
  return entry < last ? { at, entry: entry + ONE, skip: 0 } : startOfLedger(span, at + 1);
}

/** The place of the entry before `place`. */
export function placeBefore(span: Span, { at, entry }: Place): Place | undefined {
  if (entry > ZERO) return { at, entry: entry - ONE, skip: 0 };
  const before = span[at - 1];
  return before === undefined ? undefined : { at: at - 1, entry: before.last, skip: 0 };
}

export function lastPlace(span: Span): Place | undefined {
  const ledger = span.at(-1);
  return ledger === undefined ? undefined : { at: span.length - 1, entry: ledger.last, skip: 0 };
}

/** The place of the message `id`, or of the first one behind it where it is not there. */
export function placeOf(span: Span, { ledger, entry, batch = 0 }: MessageId): Place | undefined {
  const at = span.findIndex((each) => each.id >= ledger);
  const found = span[at];
  if (found === undefined) return undefined;
  if (found.id > ledger) return startOfLedger(span, at);
  return entry > found.last ? startOfLedger(span, at + 1) : { at, entry, skip: batch };
}

/** `place` and the ones that follow it in `step`'s direction, at most `count`. */
export function placesFrom(
  span: Span,
  place: Place | undefined,
  count: number,
  step: (span: Span, place: Place) => Place | undefined = placeBehind,
): readonly Place[] {
  const places: Place[] = [];
  for (let next = place; next !== undefined && places.length < count; next = step(span, next)) places.push(next);
  return places;
}
