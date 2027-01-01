/**
 * What reads the hits of one search from its start to its end: most searches from window to window (follow.ts), and
 * with one request a search whose next request would have an order of its own.
 */
import type { JsonObject } from "./answer";
import type { Send } from "./client";
import { TypesenseError } from "./errors";
import { type Ask, createFollower, type Follower, WINDOW } from "./follow";
import { bounded, CUT, readAtOnce, uneven } from "./notices";
import type { Part, Reader } from "./pages";
import type { AtOnce, SearchRequest } from "./request";
import { rowOf } from "./rows";
import { type Found, type Hit, searchFor, type Window } from "./search";

/** How many hits the server of a session gives to one search, which is known once it refused more. */
export interface PageSize {
  most: number;
}

export const usualPageSize = (): PageSize => ({ most: WINDOW });

/** The most MiB of an answer with several hits, for the pages of many people are read at the same time. */
const PART_MIB = 4;

/** Whether the server ranked `hit` by its text and its vector together, which it does for an embedded field too. */
const isFused = ({ said }: Hit): boolean => said.hybrid_search_info !== undefined;

/** How a read stands, of either kind. */
interface Stand {
  /** The place behind the last row read. */
  readonly at: number;
  readonly found: number;
  readonly cut: boolean;
  readonly ended: boolean;
  /** Why a read at once left some of the hits: the text's own limit, or the order of its next request. */
  readonly rest?: AtOnce | "limit" | undefined;
}

/** `asked` once more where the server gives fewer hits to one search than it was asked for. */
async function withinPageSize<Answered>(size: PageSize, asked: () => Promise<Answered>): Promise<Answered> {
  try {
    return await asked();
  } catch (error) {
    const cause = error instanceof TypesenseError ? error.cause : undefined;
    if (cause?.is !== "page-too-large" || cause.most < 1 || cause.most >= size.most) throw error;
    size.most = cause.most;
    return asked();
  }
}

interface ReaderState {
  readonly follower: Follower;
  /** The stand of a read that was done at once. */
  readonly once: Stand | undefined;
  /** How many rows were read from window to window. */
  readonly given: number;
  /** Whether what there is to say at the end was said. */
  readonly told: boolean;
}

/** What reads the hits of `request`. */
export function hitsReader(send: Send, request: SearchRequest, size: PageSize): Reader {
  const { q, offset, limit } = request;
  const from = (sends: Send, { follower, once: readOnce, given: wasGiven, told: wasTold }: ReaderState): Reader => {
    let once = readOnce;
    let given = wasGiven;
    let told = wasTold;

    const windows = (each: readonly Window[], maxMib?: number) => searchFor(sends, request, each, maxMib);
    const partOf = (hits: readonly Hit[], weight: number): Part => ({ rows: hits.map((hit) => rowOf(hit, q)), weight });

    async function atOnce(why: AtOnce): Promise<Part> {
      const most = Math.min(size.most, limit ?? size.most);
      const { found: answers, weight } = await windows([{ offset, limit: most }]);
      const { hits, found, cut } = answers[0] as Found;
      const at = offset + hits.length;
      // Without a k the server finds as many neighbours as it is asked for, and says that no more match.
      const isFull = hits.length === most && (at < found || why === "no-k");
      const rest = isFull ? (most === limit ? "limit" : why) : undefined;
      once = { at, found, cut, ended: true, rest };
      return partOf(hits, weight);
    }

    /** Whether the first hits say that they have an order of their own, which the text did not. */
    let fused = false;
    const ask: Ask = async (each, alone) => {
      const answer = await windows(each, alone ? undefined : PART_MIB);
      if (follower.found === 0 && answer.found[0]?.hits.some(isFused) === true) fused = true;
      return answer;
    };
    const stand = (): Stand => once ?? follower;
    /** How many rows there are from the offset of the text on, as the last answer says. */
    const there = (): number => Math.max(0, follower.found - offset);
    const isEven = (): boolean => once !== undefined || given === there();

    return {
      async next(count) {
        const why = request.atOnce;
        if (why !== undefined) return withinPageSize(size, () => atOnce(why));
        const { hits, weight } = await withinPageSize(size, () => follower.next(ask, count));
        if (fused) return atOnce("fused");
        given += hits.length;
        return partOf(hits, weight);
      },
      get ended() {
        return stand().ended;
      },
      get whole() {
        const { at, found, cut, ended, rest } = stand();
        return ended && !cut && rest === undefined && at >= found && isEven();
      },
      get found() {
        return stand().found;
      },
      /** A read at once cannot be had in smaller parts. */
      inParts: request.atOnce === undefined,
      get weight() {
        return follower.weight;
      },
      atEnd() {
        const { at, found, cut, ended, rest } = stand();
        if (!ended || told) return [];
        told = true;
        if (cut) return [CUT];
        if (rest === "limit") return [];
        if (rest !== undefined) return [readAtOnce(at - offset, rest)];
        if (at < found) return [bounded(found, at)];
        return isEven() ? [] : [uneven(given, there())];
      },
      onward: (next) => from(next, { follower: follower.copy(), once, given, told }),
    };
  };
  return from(send, {
    follower: createFollower(offset, () => size.most),
    once: undefined,
    given: 0,
    told: false,
  });
}
