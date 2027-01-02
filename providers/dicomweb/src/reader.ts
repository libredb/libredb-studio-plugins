/**
 * What reads the result of one request from its start to its end.
 *
 * An archive does not say that more rows follow, and one with a smaller cap of its own may answer fewer than it was
 * asked for. So a short answer is not the end: each later request begins at the last row that was read, and a result
 * ends with an answer that brings no new one. The row they share shows too whether the list moved meanwhile. Metadata is
 * one answer.
 *
 * An archive may also count the limit before it looks at a filter, and leave out rows that fit then. So once a search with
 * a filter is answered with fewer rows than its limit, the rest of it is asked for without one.
 *
 * An archive may find a patient by another number than the one its rows state. Where a row has another one than was asked
 * for, the same part is asked for once more with the other numbers of each patient, which then have to hold it.
 *
 * An archive may refuse to begin at a later row in a search by an element it does not keep ready. It is asked from the
 * start again then, for as many rows more, and what was read before is taken off.
 *
 * What was read counts only once an answer passed every check, so a request that failed is sent again as it was.
 */
import { type JsonObject, memberOf } from "./answer";
import type { Answer, Client, Send } from "./client";
import { elementsOf } from "./values";
import { numberOf } from "./elements";
import { DicomwebError, isTooLarge, notAskedFor } from "./errors";
import { type Filter, FILTERS, FINDS } from "./filters";
import {
  archiveSays,
  firstOf,
  FUZZY,
  moved,
  NO_METADATA,
  noFurther,
  noMatch,
  noneBehind,
  otherModalities,
  PLUS,
  sameAgain,
  several,
  unstated,
  unsure,
  withoutValue,
} from "./notices";
import type { MetadataRequest, ReadRequest, SearchRequest } from "./request";
import type { SearchRoute, Uids } from "./routes";
import { checkerOf, isOfSeveral, OTHER_NUMBERS, valuesOf, type Verdict } from "./row-check";

/** What one answer brought. */
export interface Part {
  /** The rows that were not read before, which may be none. */
  readonly rows: readonly JsonObject[];
  /** About what they take in memory. */
  readonly weight: number;
}

/** What reads a result. A read that fails leaves it where it was. */
export interface Reader {
  /** Reads on. A search asks for about `count` rows. */
  next(count: number): Promise<Part>;
  /** Whether nothing is left to read. */
  readonly ended: boolean;
  /** Whether what it read is all there was, as far as can be told. */
  readonly whole: boolean;
  /** What there is to say that was not said yet, without the counts that may still grow where it `goesOn`. */
  said(goesOn?: boolean): readonly string[];
  /** About what it keeps in memory to go on. */
  readonly weight: number;
  /** A reader that goes on from here with another call's `send`, whatever this one does meanwhile. */
  onward(send: Send): Reader;
}

export interface ReaderContext {
  readonly quotes: Client["quotes"];
}

/** The most rows one request asks for: the smallest most of the archives whose documents state one. */
const MOST = 200;
/** How many rows are remembered as shown. */
const MAX_SEEN = 50_000;
/** About what one of them takes in memory. */
const SEEN_BYTES = 128;

const ROW_TOO_LARGE =
  "Even the fewest rows this search can be asked for are larger than one answer may be, 32 MiB or 1,000,000 values. Name fewer elements in includefield, or narrow the search.";
const REST_TOO_LARGE =
  "What is left of this search is larger than one answer may be, 32 MiB or 1,000,000 values. Narrow the search.";
const METADATA_TOO_LARGE =
  "The metadata here is larger than one answer may hold, 32 MiB or 1,000,000 values. Search the instances with the elements you need: GET /studies/<UID>/instances?includefield=Rows,Columns";

/** A text of an archive that says its own cap cut the answer, which the reader goes on behind anyway. */
const CUT = /additional results/i;

const uidFilter = (word: string): Filter => {
  const found = FILTERS.instances.find((each) => each.word === word);
  if (found === undefined) throw new Error(`${word} is no filter`);
  return found;
};
const LEVELS = {
  study: uidFilter("StudyInstanceUID"),
  series: uidFilter("SeriesInstanceUID"),
  instance: uidFilter("SOPInstanceUID"),
} satisfies Readonly<Record<keyof Uids, Filter>>;
const UID_OF: Readonly<Record<string, Filter>> = {
  studies: LEVELS.study,
  series: LEVELS.series,
  instances: LEVELS.instance,
};
const PATIENT = numberOf("PatientID") as string;

const textIn = (row: JsonObject, number: string): string | undefined => {
  const [value] = valuesOf(memberOf(row, number));
  return typeof value === "string" ? value : undefined;
};

/** What tells a row from the others: its UID, beside the patient, since two of them may hold a study of the same UID. */
function keyOf(row: JsonObject, { word, number }: Filter): string {
  const uid = textIn(row, number);
  if (uid === undefined) throw notAskedFor(`The archive's answer has a row without ${word}.`);
  return `${uid} ${textIn(row, PATIENT) ?? ""}`;
}

/** Refuses an answer with a row of another study, series or instance than the path names. */
function checkPath(rows: readonly JsonObject[], uids: Uids): void {
  for (const [level, uid] of Object.entries(uids)) {
    const filter = LEVELS[level as keyof Uids];
    const check = checkerOf(filter, uid);
    if (rows.some((row) => check(row) === "other")) {
      throw notAskedFor(`The archive answered with another ${level} than the one the path names.`);
    }
  }
}

/** What the rows of an answer say of one filter, each verdict with how often it was given. */
type Tally = Readonly<Record<Verdict, number>>;

/** How a read stands. */
interface Stand {
  readonly answers: number;
  /** The rows that were shown. */
  readonly rows: number;
  /** The place of the last row that was read, counted from the start of the whole list. */
  readonly place: number;
  /** What tells the first row from others, and the last one. */
  readonly first: string | undefined;
  readonly last: string | undefined;
  readonly seen: ReadonlySet<string>;
  /** The most rows a request asks for, which an answer that was too large made smaller. */
  readonly most: number;
  /** The rows by what they do not say, for each word of a filter. */
  readonly unproved: ReadonlyMap<string, number>;
  /** Whether the rest is asked for without a limit. */
  readonly isOpen: boolean;
  /** Whether the archive refused to begin at a later row, so each request begins at the first one. */
  readonly fromStart: boolean;
  /** Whether the other numbers of each patient are asked for with the rows. */
  readonly withNumbers: boolean;
  /** Whether some rows are known to be out of reach. */
  readonly isShort: boolean;
  readonly ended: boolean;
  /** The sentences by what they are about, and those of them that were said. */
  readonly sentences: ReadonlyMap<string, string>;
  readonly told: ReadonlySet<string>;
}

const START: Omit<Stand, "place"> = {
  answers: 0,
  rows: 0,
  first: undefined,
  last: undefined,
  seen: new Set(),
  most: MOST,
  unproved: new Map(),
  isOpen: false,
  fromStart: false,
  withNumbers: false,
  isShort: false,
  ended: false,
  sentences: new Map(),
  told: new Set(),
};

/** The sentence that refuses an answer, since `other` of its `all` rows do not fit the filter `word`. */
function passedOver(route: SearchRoute, word: string, other: number, all: number): DicomwebError {
  const [has, of] = [other === 1 ? "has" : "have", FINDS[route]];
  return new DicomwebError(
    "database",
    `The archive passed over ${word}: ${other.toLocaleString("en-US")} of the ${all.toLocaleString("en-US")} ${of} it answered ${has} another one than was asked for. Nothing of them is shown.`,
  );
}

/** An answer, and how the next one is asked for. */
interface Given {
  readonly answer: Answer;
  /** The most rows it could have, which are any number where it was asked for without a limit. */
  readonly asked: number;
  readonly most: number;
  readonly fromStart: boolean;
}

function searchReader(sends: Send, request: SearchRequest, context: ReaderContext, from: Stand): Reader {
  const { route, uids, filters, fields, fuzzy, limit, offset, query, hides } = request;
  const uid = UID_OF[FINDS[route]] as Filter;
  const checks = filters
    .filter(({ filter: { form } }) => !(fuzzy && form === "name"))
    .map(({ filter, value }) => ({ filter, check: checkerOf(filter, value) }));
  let at = from;

  const asking = (...range: readonly string[]): Promise<Answer> =>
    sends({ route, uids, query: [query, ...numbers(), ...range].filter((part) => part !== "").join("&"), hides });
  const numbers = (): readonly string[] => (at.withNumbers ? [`includefield=${OTHER_NUMBERS}`] : []);

  const isRefused = (error: unknown): boolean => error instanceof DicomwebError && error.answered?.status === 400;
  /** Whether `error` is the archive's word that it does not begin this search at a later row. */
  const refusesPlace = (error: unknown): boolean => at.answers > 0 && offset === 0 && isRefused(error);

  /** An answer whose rows may not be fewer than there are. */
  const whole = (...range: readonly string[]): Promise<Answer> =>
    asking(...range).catch((error: unknown) => {
      throw isTooLarge(error) ? new DicomwebError(error.kind, REST_TOO_LARGE) : error;
    });

  /** The next answer, asked for with fewer rows where it is too large. */
  async function limited(wanted: number, place: readonly string[]): Promise<Given> {
    const least = at.last === undefined ? 1 : 2;
    for (let most = Math.min(wanted, at.most); ; most = Math.max(Math.floor(most / 8), least)) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- an answer is asked for again only after it was too large.
        const answer = await asking(`limit=${most}`, ...place);
        return { answer, asked: most, most: most < wanted ? most : at.most, fromStart: false };
      } catch (error) {
        if (!isTooLarge(error)) throw error;
        if (most <= least) throw new DicomwebError(error.kind, ROW_TOO_LARGE);
      }
    }
  }

  async function answerFor(count: number): Promise<Given> {
    // One more than is wanted, by which it is seen that more follow, and the last row once more.
    const wanted = Math.min(count, limit === undefined ? count : limit - at.rows) + (at.last === undefined ? 1 : 2);
    const asked = at.isOpen ? Number.POSITIVE_INFINITY : Math.min(wanted, MOST);
    if (!at.fromStart) {
      const place = at.place === 0 ? [] : [`offset=${at.place}`];
      try {
        return at.isOpen
          ? { answer: await whole(...place), asked, most: at.most, fromStart: false }
          : await limited(wanted, place);
      } catch (error) {
        if (!refusesPlace(error)) throw error;
      }
    }
    // The search itself was answered before, so a refusal is about how far into it this goes.
    const answer = await whole(...(at.isOpen ? [] : [`limit=${at.place + asked}`])).catch((error: unknown) => {
      throw isRefused(error) ? new DicomwebError("query", noFurther(route, at.place + 1)) : error;
    });
    // What was read before is taken off, up to the last row of it.
    return { answer: { ...answer, rows: answer.rows.slice(at.place) }, asked, most: at.most, fromStart: true };
  }

  /** What `rows` say of each filter, where none of them has another value. */
  function checked(rows: readonly JsonObject[]): readonly (readonly [Filter, Tally])[] {
    checkPath(rows, uids);
    return checks.map(({ filter, check }) => {
      const tally = { fits: 0, other: 0, unstated: 0 };
      for (const row of rows) tally[check(row)] += 1;
      if (tally.other > 0 && filter.word !== "ModalitiesInStudy") {
        throw passedOver(route, filter.word, tally.other, rows.length);
      }
      return [filter, tally];
    });
  }

  /** Whether `rows` have another number of a patient than was asked for, and the others were not asked for yet. */
  const needsNumbers = (rows: readonly JsonObject[]): boolean =>
    !at.withNumbers &&
    checks.some(({ filter, check }) => isOfSeveral(filter) && rows.some((row) => check(row) === "other"));

  /** The elements of includefield that no row has a value for. */
  const missing = (rows: readonly JsonObject[]): readonly string[] =>
    fields.filter((field) => {
      const number = numberOf(field);
      return (
        number !== undefined && !rows.some((row) => valuesOf(memberOf(row, number)).length > 0 || hasBytes(row, number))
      );
    });

  return {
    async next(count) {
      let given = await answerFor(count);
      if (needsNumbers(given.answer.rows)) {
        at = { ...at, withNumbers: true };
        given = await answerFor(count);
      }
      const { answer, asked, most, fromStart } = given;
      const { rows, weight, said } = answer;
      checked(rows);
      const keys = rows.map((row) => keyOf(row, uid));
      // Once no more rows are remembered, an answer with the first one in it again has none that is known to be new.
      const isRound = at.seen.size >= MAX_SEEN && at.first !== undefined && keys.includes(at.first);
      const isNew = keys.map((key) => !isRound && key !== at.last && !at.seen.has(key));
      const fresh = rows.filter((_, place) => isNew[place]);
      const shown = limit === undefined ? fresh : fresh.slice(0, limit - at.rows);
      const isCut = shown.length < fresh.length;
      const all = at.rows + shown.length;
      const isOpen = filters.length > 0 && rows.length < asked;
      const ended = isCut || isRound || (fresh.length === 0 && (!isOpen || at.isOpen));
      // Without a limit the last row may stand behind others that were read: only a row that is gone moved the list.
      const isSame = at.last === undefined || keys[0] === at.last || (at.isOpen && keys.includes(at.last));
      const isAgain = isRound || (at.place > offset && keys[0] === at.first && fresh.length === 0);

      const seen = new Set(at.seen);
      for (const key of keys) if (seen.size < MAX_SEEN) seen.add(key);
      const unproved = new Map(at.unproved);
      for (const [{ word }, { other, unstated: none }] of checked(shown)) {
        unproved.set(word, (unproved.get(word) ?? 0) + other + none);
      }

      const sentences = new Map(at.sentences);
      const say = (about: string, sentence: string): void => void sentences.set(about, sentence);
      if (fuzzy) say("fuzzy", FUZZY);
      if (said !== undefined && !CUT.test(said)) say("archive", archiveSays(context.quotes(said, hides)));
      for (const [word, rowsOf] of unproved) {
        if (rowsOf > 0)
          say(word, word === "ModalitiesInStudy" ? otherModalities(rowsOf) : unstated(route, rowsOf, word));
      }
      if (at.answers === 0 && shown.length > 0) {
        const without = missing(shown);
        if (without.length > 0) say("fields", withoutValue(without));
      }
      if (at.answers > 0 && fresh.length > 0) say("several", several(route));
      if (isAgain) say("moved", sameAgain(route));
      else if (!isSame) say("moved", moved(route));
      if (ended && all === 0) {
        const none = offset > 0 ? noneBehind(route, offset) : noMatch(route);
        say("none", filters.some(({ value }) => value.includes("+")) ? `${none} ${PLUS}` : none);
      }
      const isUnsure = fromStart && fresh.length === 0 && isSame;
      if (isUnsure) say("unsure", unsure(route, all));
      if (isCut) say("limit", firstOf(route, all));

      at = {
        answers: at.answers + 1,
        rows: all,
        place: at.place + Math.max(rows.length - 1, 0),
        first: at.first ?? keys[0],
        last: keys.at(-1) ?? at.last,
        seen,
        most,
        unproved,
        isOpen,
        fromStart,
        withNumbers: at.withNumbers,
        isShort: at.isShort || !isSame || isAgain || isUnsure,
        ended,
        sentences,
        told: at.told,
      };
      return { rows: shown.map(elementsOf), weight };
    },
    get ended() {
      return at.ended;
    },
    get whole() {
      return at.ended && !at.isShort;
    },
    said(goesOn = false) {
      const waiting = [...at.sentences]
        .filter(([about, sentence]) => !at.told.has(sentence) && !(goesOn && at.unproved.has(about)))
        .map(([, sentence]) => sentence);
      at = { ...at, told: new Set([...at.told, ...waiting]) };
      return waiting;
    },
    get weight() {
      return at.seen.size * SEEN_BYTES;
    },
    onward: (send) => searchReader(send, request, context, at),
  };
}

/** Whether the element `number` of `row` is bytes, here or left in the archive. */
const hasBytes = (row: JsonObject, number: string): boolean => {
  const element = memberOf(row, number);
  return memberOf(element, "InlineBinary") !== undefined || memberOf(element, "BulkDataURI") !== undefined;
};

/** A reader of the one answer metadata comes in, with a row for each instance. */
function metadataReader(send: Send, { route, uids, hides }: MetadataRequest, { quotes }: ReaderContext): Reader {
  let ended = false;
  let waiting: readonly string[] = [];
  return {
    async next() {
      const { rows, weight, said } = await send({ route, uids, hides }).catch((error: unknown) => {
        throw isTooLarge(error) ? new DicomwebError(error.kind, METADATA_TOO_LARGE) : error;
      });
      checkPath(rows, uids);
      ended = true;
      waiting = [
        ...(rows.length === 0 ? [NO_METADATA] : []),
        ...(said === undefined ? [] : [archiveSays(quotes(said, hides))]),
      ];
      return { rows: rows.map(elementsOf), weight };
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

/** What reads the result of `request`. */
export function readerOf(send: Send, request: ReadRequest, context: ReaderContext): Reader {
  return request.reads === "metadata"
    ? metadataReader(send, request, context)
    : searchReader(send, request, context, { ...START, place: request.offset });
}
