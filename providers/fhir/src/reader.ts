/**
 * What reads the result of one request from its start to its end. A search and a history go on from answer to answer
 * over the server's own link to the next page, since no request could name the place of a record; a record, a version
 * and a count are one answer.
 *
 * What was read counts only once an answer passed every check, so a request that failed is sent again as it was.
 */
import { figureOf, type JsonObject, listOf, memberOf } from "./answer";
import { bundleOf, checkRecord, type Entry, historyEntries, searchEntries } from "./bundle";
import type { Answer, Client, Send } from "./client";
import { FhirError, isTooLarge } from "./errors";
import { type Addresses, nextRequest } from "./links";
import {
  BARE_DAY,
  estimated,
  fewer,
  firstOf,
  NO_MATCH,
  NO_VERSION,
  PLUS,
  serverSays,
  SEVERAL,
  SUBSETTED,
  unchecked,
  WITHOUT_RECORD,
} from "./notices";
import type { ReadRequest, RecordRequest, SearchRequest } from "./request";
import type { FhirRequest } from "./routes";
import { foundRow, versionRow } from "./rows";
import { checkUsed, linkOf } from "./self-link";
import { elementsOf } from "./values";

/** What one answer brought. */
export interface Part {
  /** The rows that were not read before, which may be none. */
  readonly rows: readonly JsonObject[];
  /** About what they take in memory. */
  readonly weight: number;
}

/** What reads a result. A read that fails leaves it where it was. */
export interface Reader {
  /** Reads on. The first request asks for about `count` rows; the size of the later ones is the server's. */
  next(count: number): Promise<Part>;
  /** Whether nothing is left to read. */
  readonly ended: boolean;
  /** Whether what it read is all there was, as far as the server says. */
  readonly whole: boolean;
  /** What there is to say that was not said yet. */
  said(): readonly string[];
  /** About what it keeps in memory to go on. */
  readonly weight: number;
  /** A reader that goes on from here with another call's `send`, whatever this one does meanwhile. */
  onward(send: Send): Reader;
}

export interface ReaderContext {
  readonly addresses: Addresses;
  readonly quotes: Client["quotes"];
}

/** The most records one request asks for: a page of Studio's, and the one by which it sees that more follow. */
const MOST = 501;
/** How many included records are remembered as shown. Each comes again with every page that leads to it. */
const MAX_INCLUDED = 50_000;
/** About what one of them takes in memory. */
const INCLUDED_BYTES = 128;
const MAX_EMPTY = 20;

const TOO_LARGE =
  "The records here are larger than one answer may hold, 32 MiB or 1,000,000 values. Name the elements to read in _elements, or write a smaller _count.";
const ONLY_EMPTY = `The server gave ${MAX_EMPTY} pages in a row without a record. Narrow the search.`;
const CIRCLE = "The server's link to the next page leads back to a page that was read, so nothing more can be read.";
const NO_NUMBER = "The server stated no number.";

const formOf = (pairs: readonly (readonly [string, string])[]): string =>
  new URLSearchParams(pairs.map(([name, value]) => [name, value])).toString();

/** What a search and a history have in common and how they differ. */
interface Pages {
  readonly type: "searchset" | "history";
  first(count: number): FhirRequest;
  /** Whether a first answer that is too large may be asked for with fewer records. */
  readonly hasCount: boolean;
  entries(bundle: JsonObject): readonly Entry[];
  check(bundle: JsonObject): void;
  /** The search it is the result of, or undefined for a history. */
  readonly search: SearchRequest | undefined;
  readonly hides: readonly string[];
  readonly limit: number | undefined;
  /** What there is to say before the first answer. */
  readonly before: readonly string[];
  /** What there is to say of a result without a row. */
  readonly none: readonly string[];
  /** Whether the text asks for a part of each record. */
  readonly inPart: boolean;
  readonly isEstimate: boolean;
  /** What the server counts. */
  readonly counts: string;
}

function searchPages(request: SearchRequest): Pages {
  const { kind, pairs, filters, limit, hides, isUnchecked, hasPlus, hasBareDay } = request;
  const has = (name: string): boolean => pairs.some(([each]) => each === name);
  return {
    type: "searchset",
    first: (count) => ({ route: "search", kind, form: formOf([...pairs, ["_count", String(count)]]), hides }),
    hasCount: true,
    entries: (bundle) => searchEntries(bundle, request),
    check: (bundle) => checkUsed(bundle, filters),
    search: request,
    hides,
    limit,
    before: [...(isUnchecked ? [unchecked(kind)] : []), ...(hasBareDay ? [BARE_DAY] : [])],
    none: hasPlus ? [`${NO_MATCH} ${PLUS}`] : [NO_MATCH],
    inPart: has("_summary") || has("_elements"),
    isEstimate: pairs.some(([name, value]) => name === "_total" && value === "estimate"),
    counts: "matches",
  };
}

const historyPages = (request: RecordRequest): Pages => ({
  type: "history",
  first: () => ({ route: "history", kind: request.kind, id: request.id, hides: [request.id] }),
  hasCount: false,
  entries: (bundle) => historyEntries(bundle, request),
  check: () => undefined,
  search: undefined,
  hides: [request.id],
  limit: undefined,
  before: [],
  none: [NO_VERSION],
  inPart: true,
  isEstimate: false,
  counts: "versions",
});

const isSubsetted = (record: JsonObject): boolean =>
  listOf(record.meta, "tag").some((tag) => memberOf(tag, "code") === "SUBSETTED");

/** How a read stands. */
interface Stand {
  /** The next request, or undefined before the first one and behind the last. */
  readonly next: FhirRequest | undefined;
  /**
   * A link that was met, which a later one equal to it closes a circle with. It moves on at the answers 1, 2, 4, 8 and
   * so on, so a circle of any length is met by the one.
   */
  readonly mark: string | undefined;
  readonly answers: number;
  /** The matches read, and the rows, which the included records are among. */
  readonly matches: number;
  readonly rows: number;
  /** The answers without a row since the last one with some. */
  readonly empty: number;
  readonly total: number | undefined;
  readonly included: ReadonlySet<string>;
  readonly ended: boolean;
  /** The sentences that are to be said, and those that were. */
  readonly waiting: readonly string[];
  readonly told: readonly string[];
}

const START: Stand = {
  next: undefined,
  mark: undefined,
  answers: 0,
  matches: 0,
  rows: 0,
  empty: 0,
  total: undefined,
  included: new Set(),
  ended: false,
  waiting: [],
  told: [],
};

function pagesReader(sends: Send, pages: Pages, context: ReaderContext, from: Stand): Reader {
  const { limit, hides, isEstimate } = pages;
  let at = from;

  const isShort = (): boolean => at.ended && !isEstimate && limit === undefined && (at.total ?? 0) > at.matches;

  /** The first answer, asked for with fewer records where it is too large. */
  async function firstAnswer(count: number): Promise<Answer> {
    for (let most = Math.min(count, limit ?? MOST, MOST); ; most = Math.floor(most / 8) || 1) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- an answer is asked for again only after it was too large.
        return await sends(pages.first(most));
      } catch (error) {
        if (!isTooLarge(error) || !pages.hasCount || most === 1) throw error;
      }
    }
  }

  async function answerFor(count: number): Promise<Answer> {
    try {
      return at.next === undefined ? await firstAnswer(count) : await sends({ ...at.next, hides });
    } catch (error) {
      throw isTooLarge(error) ? new FhirError(error.kind, TOO_LARGE) : error;
    }
  }

  /** The rows of `entries` that were not shown yet, up to the limit, and what the entries say. */
  function taken(entries: readonly Entry[]) {
    const rows: JsonObject[] = [];
    const said: string[] = [];
    const included = new Set(at.included);
    let { matches } = at;
    let isCut = false;
    const isPartial = (record: JsonObject | undefined): void => {
      if (record !== undefined && !pages.inPart && isSubsetted(record)) said.push(SUBSETTED);
    };
    for (const each of entries) {
      if (each.is === "said") said.push(serverSays(context.quotes(each.text, hides)));
      else if (each.is === "bare") said.push(WITHOUT_RECORD);
      else if (each.is === "included") {
        const { resourceType, id } = each.record;
        const name = typeof id === "string" ? `${String(resourceType)}/${id}` : undefined;
        if (name !== undefined && included.has(name)) continue;
        if (name !== undefined && included.size < MAX_INCLUDED) included.add(name);
        isPartial(each.record);
        rows.push(foundRow(each.record, true));
      } else if (matches === limit) isCut = true;
      else {
        matches += 1;
        isPartial(each.record);
        rows.push(each.is === "version" ? versionRow(each.entry, each.record) : foundRow(each.record, false));
      }
    }
    return { rows, said, included, matches, isCut };
  }

  return {
    async next(count) {
      const { body, weight } = await answerFor(count);
      const bundle = bundleOf(body, pages.type);
      if (at.answers === 0) pages.check(bundle);
      const { rows, said, included, matches, isCut } = taken(pages.entries(bundle));
      const link = linkOf(bundle, "next");
      if (link !== undefined && link === at.mark) throw new FhirError("query", CIRCLE);
      const empty = rows.length === 0 ? at.empty + 1 : 0;
      if (link !== undefined && empty === MAX_EMPTY) throw new FhirError("query", ONLY_EMPTY);
      const total = figureOf(bundle.total) ?? at.total;
      const isFull = matches === limit;
      const ended = link === undefined || isFull;
      const allRows = at.rows + rows.length;
      const answers = at.answers + 1;
      const isMore = isFull && (isCut || link !== undefined || (!isEstimate && (total ?? 0) > matches));
      const now = [
        ...(at.answers === 0 ? pages.before : []),
        ...said,
        ...(at.answers === 1 ? [SEVERAL] : []),
        ...(isEstimate && total !== undefined ? [estimated(total)] : []),
        ...(ended && allRows === 0 ? pages.none : []),
        ...(limit !== undefined && isMore ? [firstOf(limit)] : []),
        ...(ended && !isFull && !isEstimate && (total ?? 0) > matches
          ? [fewer(total ?? 0, matches, pages.counts)]
          : []),
      ];
      at = {
        next: ended ? undefined : nextRequest(link, context.addresses, pages.search),
        mark: Number.isInteger(Math.log2(answers)) ? link : at.mark,
        answers,
        matches,
        rows: allRows,
        empty,
        total,
        included,
        ended,
        waiting: [...new Set([...at.waiting, ...now])].filter((sentence) => !at.told.includes(sentence)),
        told: at.told,
      };
      return { rows, weight };
    },
    get ended() {
      return at.ended;
    },
    get whole() {
      return at.ended && !isShort();
    },
    said() {
      const { waiting, told } = at;
      at = { ...at, waiting: [], told: [...told, ...waiting] };
      return waiting;
    },
    get weight() {
      return at.included.size * INCLUDED_BYTES;
    },
    onward: (send) => pagesReader(send, pages, context, at),
  };
}

/** A reader of one answer, which has one row. */
function onceReader(read: () => Promise<Part & { readonly said?: readonly string[] }>): Reader {
  let ended = false;
  let waiting: readonly string[] = [];
  return {
    async next() {
      const part = await read();
      ended = true;
      waiting = part.said ?? [];
      return part;
    },
    get ended() {
      return ended;
    },
    get whole() {
      return ended;
    },
    said() {
      const now = waiting;
      waiting = [];
      return now;
    },
    weight: 0,
    onward() {
      return this;
    },
  };
}

/** The number of the records a search matches, in an answer to one that asks for it alone. */
export function countIn(body: unknown, filters: readonly string[]): unknown {
  const bundle = bundleOf(body, "searchset");
  checkUsed(bundle, filters);
  const { total } = bundle;
  if (figureOf(total) === undefined) throw new FhirError("database", NO_NUMBER);
  return total;
}

async function readCount(send: Send, request: SearchRequest, { quotes }: ReaderContext) {
  const { kind, pairs, filters, hides } = request;
  const { body, weight } = await send({ route: "search", kind, form: formOf(pairs), hides });
  const total = countIn(body, filters);
  const { before, isEstimate } = searchPages(request);
  const texts = searchEntries(body as JsonObject, request).flatMap((each) => (each.is === "said" ? [each.text] : []));
  const said = [
    ...before,
    ...texts.map((text) => serverSays(quotes(text, hides))),
    ...(isEstimate ? [estimated(figureOf(total) ?? 0)] : []),
  ];
  return { rows: [{ total }], weight, said };
}

async function readRecord(send: Send, request: RecordRequest): Promise<Part> {
  const { reads, kind, id, version } = request;
  const { body, weight } = await send({
    route: reads,
    kind,
    id,
    ...(version === undefined ? {} : { version }),
    hides: [id],
  });
  return { rows: [elementsOf(checkRecord(body, request))], weight };
}

/** What reads the result of `request`. */
export function readerOf(send: Send, request: ReadRequest, context: ReaderContext): Reader {
  if (request.reads === "history") return pagesReader(send, historyPages(request as RecordRequest), context, START);
  if (request.reads !== "search") return onceReader(() => readRecord(send, request as RecordRequest));
  if (request.countOnly) return onceReader(() => readCount(send, request, context));
  return pagesReader(send, searchPages(request), context, START);
}
