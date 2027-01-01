/**
 * Searches as the rest of the package asks for them: one page of an answer, and every page of a short one. An answer
 * that a limit ended keeps the entries that came before it.
 */
import { BOUNDS } from "./bounds";
import type { Reader } from "./client";
import type { Connection } from "./connection";
import { LdapError, notLdap, tooLarge } from "./errors";
import { type Entry, PART_WEIGHT, type Result } from "./messages";
import { CODES, searchRefusal } from "./refusals";
import type { PageOf, Search } from "./requests";

/** Why an answer ended before its last entry: a code of the server, or a bound of the package. */
export type Cut = { readonly result: Result } | { readonly bound: LdapError };

/** One page of an answer. */
export interface Found {
  readonly entries: readonly Entry[];
  /** The addresses of each part that another server holds. */
  readonly references: readonly (readonly string[])[];
  /** What the next page is asked for with, undefined behind the last. */
  readonly cookie: Buffer | undefined;
  readonly cut: Cut | undefined;
  readonly weight: number;
}

const ENDED_BY_LIMIT: ReadonlySet<number> = new Set([
  CODES.timeLimitExceeded,
  CODES.sizeLimitExceeded,
  CODES.adminLimitExceeded,
]);

const TOO_MANY = "The answer holds too many values at once. Name fewer attributes, or a smaller -z.";

const isBound = (error: unknown): error is LdapError =>
  error instanceof LdapError && error.kind === "byte-budget-refusal";

/**
 * One page of `search` on `connection`.
 *
 * @throws {LdapError} Where the server answers with a failure and no entry came before it.
 */
export async function ask(
  reader: Reader,
  connection: Connection,
  search: Search,
  page: PageOf | undefined,
): Promise<Found> {
  const entries: Entry[] = [];
  const references: (readonly string[])[] = [];
  let weight = 0;
  const weigh = (more: number): void => {
    weight += more;
    if (weight > BOUNDS.answerWeight) throw tooLarge(TOO_MANY);
  };
  const found = (cookie: Buffer | undefined, cut: Cut | undefined): Found => ({
    entries,
    references,
    cookie,
    cut,
    weight,
  });
  let result: Result;
  try {
    result = await connection.search(
      search,
      page,
      {
        bytes: reader.count,
        entry(entry) {
          entries.push(entry);
          weigh(entry.weight);
        },
        reference(addresses) {
          references.push(addresses);
          weigh(PART_WEIGHT);
        },
      },
      reader.wait(),
    );
  } catch (error) {
    if (!isBound(error) || entries.length === 0) throw error;
    return found(undefined, { bound: error });
  }
  const { code, cookie, referrals } = result;
  if (code === CODES.success) return found(cookie === undefined || cookie.length === 0 ? undefined : cookie, undefined);
  if (code === CODES.referral || code === CODES.partialResults) {
    references.push(referrals);
    return found(undefined, undefined);
  }
  if (ENDED_BY_LIMIT.has(code) || entries.length > 0) return found(undefined, { result });
  throw searchRefusal(result, search.base, reader.options);
}

/** The entries of a search that asks for one entry, or for few. */
export async function readFew(reader: Reader, search: Search): Promise<Found> {
  const { connection, value } = await reader.take((taken) => ask(reader, taken, search, undefined));
  reader.giveBack(connection);
  return value;
}

/** What a search read whole may have at most, and how many entries one request asks for. */
export interface Most {
  readonly size: number;
  readonly entries: number;
  readonly bytes: number;
}

/** Why `gather` did not read on: the answer is over, was cut, or is larger than what was asked for. */
export type GatherEnd = "whole" | "more" | Cut;

/** Hands every entry of `search` to `take`, page after page and as far as `most`. */
export async function gather(
  reader: Reader,
  search: Search,
  most: Most,
  take: (entry: Entry) => void,
): Promise<GatherEnd> {
  let count = 0;
  let bytes = 0;
  let empty = 0;
  let cookie: Buffer = Buffer.alloc(0);
  let end: GatherEnd | undefined;
  const { connection } = await reader.take(async (taken) => {
    while (end === undefined) {
      // One more than may be shown, which tells whether there are more.
      const size = Math.min(most.size, most.entries + 1 - count);
      // oxlint-disable-next-line no-await-in-loop -- each page is asked for with what the one before it ended with.
      const found = await ask(reader, taken, search, { size, cookie });
      for (const entry of found.entries.slice(0, most.entries - count)) take(entry);
      count += found.entries.length;
      bytes += found.weight;
      empty = found.entries.length === 0 ? empty + 1 : 0;
      if (count > most.entries) end = "more";
      else if (found.cut !== undefined) end = found.cut;
      else if (found.cookie === undefined) end = "whole";
      else if (bytes > most.bytes) end = "more";
      else if (empty > 0 && (found.cookie.equals(cookie) || empty > BOUNDS.emptyPages)) throw notLdap();
      else cookie = found.cookie;
    }
  });
  // A connection on which an answer stands open is not used for another.
  if (end === "more") connection.close();
  else reader.giveBack(connection);
  return end as GatherEnd;
}
